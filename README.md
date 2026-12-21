# Sangamark

A self-hosted workspace where teams write and share Markdown documents together, with a Google Docs-style editor.

Each team runs its own server. Everyone signs in to it from the browser, and later from Mac and Windows apps that also work offline.

## What works today

- **First-run setup:** the first visit creates the admin account.
- **Sign-in:** email and password, with short-lived access tokens and rotating refresh tokens. You can sign out everywhere.
- **Members:** admins add, disable and remove people, and change their roles. The last admin is protected. A removed member's files pass to someone you choose.
- **Folders:** nest folders inside folders, drag and drop to move or reorder, rename inline, and right-click for more actions.
- **Editor:** a toolbar with text styles, bold, italic, underline and strikethrough, links (Ctrl/⌘+K), lists, checklists, quotes, code, tables, images and divider lines.
- **Live co-editing:** any number of people can edit the same document at once. Changes merge automatically and are saved within seconds.
- **Presence:** you see other people's cursors with their names, avatars of who is in the document (editing or just viewing), and a dot in the sidebar on documents others have open.
- **Sharing, like Google Drive:**
  - New items are private to their owner.
  - Share with people, groups or "everyone on this server" as Viewer, Commenter or Editor.
  - Turn on "anyone on this server with the link".
  - Sharing a folder shares everything inside it. A restricted folder stops access passing down from the folders above it.
  - Owners can stop editors from re-sharing and can hand ownership to someone else.
  - Viewers get a read-only page, and role changes apply to open documents at once.
- **Groups:** admins create groups to share with a whole team in one step.
- **My documents and Shared with me:** the sidebar splits what you own from what others shared with you.
- **Version history:**
  - Versions save automatically after a few quiet minutes, every 30 minutes during long editing, and when everyone leaves a document.
  - You can name a version, for example "Sent to client".
  - Open any version to read it, or see what changed since the one before.
  - Restoring a version applies it as a normal edit that everyone sees at once. The text it replaces is saved first, so you can go back.
  - Any version can be copied into a new document.
- **Changelog:** each document, and each folder with everything in it, has a feed of who edited (grouped into sessions), renamed, moved, shared, restored or deleted what.
- **Comments:** comment on any selected text, which stays highlighted as people edit around it. You can also comment on the whole document. Reply, @-mention people, resolve, reopen and delete. Commenters can comment without being able to edit.
- **Notifications:**
  - A bell shows unread items for mentions, things shared with you, replies, comments and edits to documents you own or follow, and restored versions.
  - Each kind can go in the app, as a desktop notification, or by email. Mentions, shares and replies are emailed straight away; everything else goes in an hourly digest.
  - Email needs `SMTP_URL` and is otherwise off.
- **Mac and Windows apps:**
  - On first launch the app asks for your team's server address. Sign-ins are kept in the macOS Keychain or Windows Credential Manager.
  - Every document you open is kept on the computer in an encrypted SQLite database (AES-GCM, with the key in the keychain), so you can read, edit and create documents and folders offline.
  - When the server is reachable again, folder changes are replayed in order and document edits merge automatically:
    - The later of two renames wins.
    - The first of two moves wins, and the other person is told.
    - A document deleted while you edited it comes back in a **Recovered** folder.
    - If your access was removed, your changes stay on your computer under **Not synced**, ready to save as `.md`.
  - Signing out removes the offline copy.
- **Live workspace:** new, renamed, moved and deleted items show up for everyone without reloading. If a document is moved to Trash while you have it open, you are told.
- **Markdown:** import `.md` files and download any document as `.md`.
- **Trash:** a deleted folder goes to Trash with everything inside it. Items can be restored for 30 days and are then purged.
- **Audit trail:** every row records who created it and who last changed it. Sign-ins, member changes and deletions also go to an audit log.
- **Images:** upload images from the toolbar, or paste or drop them in. Only PNG, JPEG, GIF and WebP are accepted, checked by their contents. They are served from private addresses with strict headers.
- **Security:**
  - Optional two-step sign-in with an authenticator app. Admins can reset it for someone who lost their phone.
  - An email is locked for 15 minutes after 5 wrong passwords.
  - Rate limits apply to sign-in and to the whole API.
- **Server page for admins:** shows members, documents, open editors, database and image storage, email status, recent backups, and a searchable audit log.
- **Light and dark mode.**

## Run it on a server

You need a Linux server with Docker and a domain name pointing at it.

```sh
git clone https://github.com/satheez/sangamark.git
cd sangamark/deploy
cp .env.example .env    # set DOMAIN, POSTGRES_PASSWORD and SESSION_SECRET
docker compose up -d --build
```

Open `https://<your domain>` and create the admin account. Caddy gets the HTTPS certificate automatically.

To try it on your own computer, set `DOMAIN=localhost` and open https://localhost. Your browser will warn about the certificate the first time.

### Backups

```sh
./backup.sh                                    # database + images into backups/
./restore.sh backups/sangamark-<date>.dump     # replaces all data with that backup
docker compose --profile backup up -d          # optional: nightly backups, kept for 14 days (BACKUP_KEEP_DAYS)
```

The admin Server page lists the backups in `deploy/backups`. Copy them off the server regularly.

### Upgrades

```sh
git pull
docker compose up -d --build
```

Database changes apply automatically on start. The server refuses to start on a database that a newer version has already upgraded.

## Develop

Requirements: Node 22+, pnpm 10, PostgreSQL 16.

```sh
pnpm install
cp .env.example .env    # points at a local Postgres database named sangamark
createdb sangamark
pnpm dev                # API on :3000, web app on http://localhost:5173
```

| Command | Does |
| --- | --- |
| `pnpm test` | Server tests against a throwaway database (`TEST_DATABASE_URL`, defaults to the local `postgres` user) |
| `pnpm typecheck` | Type-checks every package |
| `pnpm build` | Builds the web app and the server |
| `pnpm --filter @sangamark/desktop dev` | Runs the desktop app (needs Rust and the [Tauri prerequisites](https://tauri.app/start/prerequisites/)) |

### Releases

Push a tag such as `v1.0.0`. GitHub Actions builds the Mac app (Apple silicon and Intel) and the Windows app (x64 and Arm) and creates a draft release to check and publish.

### Layout

```
apps/
  server/     Fastify API, live sync server (/collab), event stream, PostgreSQL
  web/        React web app with the Tiptap editor (also the desktop apps' interface)
  desktop/    Tauri shell for Mac and Windows: keychain and SQLite
packages/
  sync/       Offline queue and sync engine used by the desktop apps
  editor/     The document model and Markdown rendering, shared by web and server
  shared/     Types and request schemas used by both
deploy/       Docker Compose, Caddy, backup and restore scripts
```

### Data model rules

- Every table uses UUIDv7 keys and has `created_at`, `created_by`, `updated_at`, `updated_by`, `deleted_at` and `deleted_by`.
- Normal operations never hard-delete. Queries skip rows with `deleted_at` set, and unique rules apply only to live rows.
- A daily job removes rows that were soft-deleted more than `TRASH_RETENTION_DAYS` ago. User accounts are kept, so names stay on everything they wrote.
- Document text is stored as Yjs state, and the server renders a Markdown copy on every save.
- Access is computed in the database (`sm_role`): the owner, plus grants on the item and on its folders up to the nearest restricted one. Admins do not see private documents.
- Each save also writes a `doc_updates` row per person with their merged changes. Rows already covered by a version are cleared out.
- Versions are kept for `TRASH_RETENTION_DAYS`, then the last one per day is kept for a year. Named versions are kept forever.

## Roadmap

1. ~~Sign-in, folders, editor, Docker setup~~
2. ~~Live co-editing, presence and cursors~~
3. ~~Permissions and sharing (Owner, Editor, Commenter, Viewer)~~
4. ~~Version history, changelog and restore~~
5. ~~Comments and notifications~~
6. ~~Mac and Windows apps with offline sync~~
7. ~~Hardening, backups and upgrades~~
