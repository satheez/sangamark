# Development setup

How to run Sangamark on your own computer, change it and check your changes. To run it for a team, see [Run it on a server](../README.md#run-it-on-a-server).

- [What you need](#what-you-need)
- [First run](#first-run)
- [The desktop app](#the-desktop-app)
- [Everyday commands](#everyday-commands)
- [How it fits together](#how-it-fits-together)
- [Where things are](#where-things-are)
- [Common tasks](#common-tasks)
- [Rules to keep](#rules-to-keep)
- [Settings](#settings)
- [Releases](#releases)
- [When something goes wrong](#when-something-goes-wrong)

## What you need

| Tool | Version | For |
| --- | --- | --- |
| [Node.js](https://nodejs.org) | 22 or newer | Everything |
| [pnpm](https://pnpm.io/installation) | 10 | Everything |
| [PostgreSQL](https://www.postgresql.org/download/) | 16 or newer | The server and its tests |
| [Rust](https://rustup.rs) | Stable | Only the desktop app |
| Xcode command line tools (Mac) or [Visual Studio C++ Build Tools and WebView2](https://tauri.app/start/prerequisites/#windows) (Windows) | Current | Only the desktop app |

On a Mac with Homebrew:

```sh
brew install node pnpm postgresql@16
brew services start postgresql@16
echo 'export PATH="$(brew --prefix)/opt/postgresql@16/bin:$PATH"' >> ~/.zshrc && source ~/.zshrc
```

If you would rather not install PostgreSQL and have Docker:

```sh
docker run -d --name sangamark-db -e POSTGRES_PASSWORD=postgres -e POSTGRES_DB=sangamark -p 5432:5432 postgres:16
```

## First run

```sh
git clone https://github.com/satheez/sangamark.git
cd sangamark
pnpm install
cp .env.example .env
createdb sangamark        # skip this if you used the Docker command above
pnpm dev
```

Check `DATABASE_URL` in `.env` before starting:

| Your PostgreSQL | `DATABASE_URL` |
| --- | --- |
| Docker command above, or a `postgres` user with password `postgres` | `postgres://postgres:postgres@localhost:5432/sangamark` (already set) |
| Homebrew or Postgres.app | `postgres://<your login name>@localhost:5432/sangamark` |

Open **http://localhost:5173**. The first visit asks you to create the admin account. The database tables are created when the server starts.

`pnpm dev` runs two things side by side, and both reload when you save a file:

| | Address | |
| --- | --- | --- |
| Web app (Vite) | http://localhost:5173 | Open this one. It passes `/api`, `/files` and `/collab` on to the server. |
| Server (Fastify) | http://localhost:3000 | API, live editing and uploaded images |

To try live editing and sharing, add a second person under **Members**, then sign in as them in a private window or another browser.

To start again from nothing, stop the server and run `dropdb sangamark && createdb sangamark`.

## The desktop app

The Mac and Windows app is the same web interface in a native window ([Tauri](https://tauri.app)), plus an offline copy of your documents. It needs a server to sign in to, so keep `pnpm dev` running and use a second terminal:

```sh
pnpm --filter @sangamark/desktop dev
```

The first build takes a few minutes. When the app asks for a server address, enter `localhost:3000`.

To build the real app:

```sh
pnpm --filter @sangamark/desktop exec tauri build --bundles app    # Mac
pnpm --filter @sangamark/desktop exec tauri build --bundles nsis   # Windows
```

The result is in `apps/desktop/src-tauri/target/release/bundle/`.

**Testing offline.** Open a document in the app, then stop the server. Within a few seconds the app shows "You are offline". Edit, create and move things, start the server again, and the changes arrive on their own within about 10 seconds. **Not synced** in the sidebar lists what is still waiting.

**Things that behave differently from a browser:**

- `window.confirm`, `window.prompt` and `window.alert` do nothing in the Mac app. Use `confirmDialog` and `promptDialog` from `components/Dialogs.tsx`.
- Links with `download` do nothing either. Use `saveMarkdown` from `lib/save.ts`, which opens the system Save window.
- To open a web page, call `openExternal` from `lib/platform.ts`.
- The app calls the server from another origin (`tauri://localhost`). A route that takes over the reply with `reply.hijack()` must send `reply.getHeaders()` itself, or the app is refused.
- macOS blocks plain `http://` to anything except your own computer, so a server on another machine needs HTTPS.

## Everyday commands

Run these from the top folder.

| Command | Does |
| --- | --- |
| `pnpm dev` | Runs the server and the web app |
| `pnpm test` | Runs the server tests |
| `pnpm typecheck` | Type-checks every package |
| `pnpm build` | Builds the web app and the server |
| `pnpm --filter @sangamark/web build:desktop` | Builds the interface for the desktop app |
| `pnpm --filter @sangamark/server exec vitest run test/offline.test.ts` | Runs one test file |
| `pnpm --filter @sangamark/server exec vitest` | Runs the tests again on every change |

**Tests** need a running PostgreSQL and a user that may create databases. Each test file makes its own database and deletes it afterwards, so your development data is safe. The default is `postgres://postgres:postgres@localhost:5432/postgres`; for Homebrew or Postgres.app, set your own:

```sh
TEST_DATABASE_URL=postgres://$USER@localhost:5432/postgres pnpm test
```

GitHub Actions runs the type-check, the tests and all three builds on every push to `main` and on every pull request.

## How it fits together

```
 Browser                        Mac / Windows app
 apps/web                       apps/desktop (Tauri) + apps/web
    |                               |            \
    |                               |             offline copy: encrypted SQLite,
    |                               |             packages/sync sends it later
    |                               |
    +---------------+---------------+
                    |
        /api        HTTP: accounts, folders, sharing, history, comments
        /api/events live stream: sidebar changes, who is where, notifications
        /collab     WebSocket: live editing (Yjs)
                    |
               apps/server (Fastify)
                    |
               PostgreSQL + uploaded images
```

**A document** is a [Yjs](https://yjs.dev) document. Everyone's edits merge without conflicts, including edits made offline. The editor ([Tiptap](https://tiptap.dev)) shows it, [Hocuspocus](https://tiptap.dev/docs/hocuspocus) carries changes between people, and the server saves it with a Markdown copy next to it. The Markdown copy is used for downloads, comparing versions and backups you can read.

**Files and folders** are rows in one table, `nodes`. Who can see what is worked out in the database by the function `sm_role`, so every route gives the same answer.

**Offline**, the app writes to its own copy and keeps a list of folder changes. When the server is back, `SyncEngine` replays the folder changes in order through `/api/sync/ops`, then sends each edited document to be merged.

## Where things are

```
apps/
  server/src/
    index.ts          Starts and stops the server
    app.ts            Puts the routes, live editing and security headers together
    config.ts         Every setting, read from the environment
    migrations.ts     Database tables, in order
    access.ts         Who can see and do what
    collab.ts         Live editing
    history.ts        Versions and the changelog
    notify.ts         Notifications and email
    maintenance.ts    Daily clean-up of old deleted rows
    routes/           One file per area of the API
  server/test/        Tests, one file per area
  web/src/
    pages/            One file per screen
    components/       Sidebar tree, editor, toolbar, dialogs, panels
    lib/              API calls, sign-in, live updates, offline copy
    styles.css        All styles, with light and dark colours at the top
  desktop/src-tauri/  Native window, keychain, Save window
packages/
  shared/             Types and request checks used by the server and the web app
  editor/             What a document can contain, and turning it into Markdown
  sync/               Sending offline changes to the server
deploy/               Docker Compose, HTTPS (Caddy), backup and restore
```

## Common tasks

**Add an API route**
1. Describe the request in `packages/shared/src/index.ts` (a zod schema).
2. Add the route to the matching file in `apps/server/src/routes/`. Check access with the helpers in `access.ts`, not with your own query.
3. Add a test next to the others in `apps/server/test/`.

**Change the database**
1. Add a new entry at the end of `migrations.ts`. Never edit one that is already on `main`: servers that ran it will not run it again.
2. Give new tables the standard columns (`${STD}`).
3. Restart `pnpm dev`. New entries apply on start.

**Let documents contain something new**
1. Add the Tiptap extension to `packages/editor/src/index.ts`. The server and the web app both use it.
2. Make sure it can be written as Markdown and read back.
3. Add a button to `components/Toolbar.tsx`.

**Change the logo**
1. `docs/brand/icon.svg` is the original. Update `apps/web/public/favicon.svg`, `components/Logo.tsx` and `apps/web/public/app-icon.png` (1024 x 1024) to match.
2. Run `pnpm --filter @sangamark/desktop icons` to make every Mac and Windows size, and delete the `android` and `ios` folders it adds.

**Do something natively in the desktop app**
1. Add a command to `apps/desktop/src-tauri/src/lib.rs`.
2. Call it from `apps/web/src/lib/platform.ts`, and give it a web version there too.

## Rules to keep

- Every table has a UUID key and `created_at`, `created_by`, `updated_at`, `updated_by`, `deleted_at` and `deleted_by`.
- Nothing is deleted straight away. Set `deleted_at` and `deleted_by`, and skip those rows when reading. The daily clean-up removes them later.
- Admins do not get access to other people's private documents.
- The interface is in English, including dates. Use `LOCALE` from `lib/time.ts`.
- Before pushing, run `pnpm typecheck && pnpm test && pnpm build`.

## Settings

The server reads these from the environment, or from `.env` in development.

| Name | Default | |
| --- | --- | --- |
| `DATABASE_URL` | required | PostgreSQL address |
| `SESSION_SECRET` | random on each start | At least 32 characters. Without it everyone is signed out when the server restarts. |
| `PUBLIC_URL` | `http://localhost:3000` | The address people open. Used in emails and security headers. |
| `PORT`, `HOST` | `3000`, `0.0.0.0` | Where the server listens |
| `WEB_DIST` | none | Folder with the built web app, so the server can serve it itself |
| `UPLOAD_DIR` | `./data/uploads` | Where uploaded images are kept |
| `MAX_UPLOAD_MB` | `20` | Largest image |
| `TRASH_RETENTION_DAYS` | `30` | Days before deleted items are gone for good |
| `VERSION_QUIET_MS` | `300000` | Save a version after this long without edits |
| `VERSION_MAX_MS` | `1800000` | Save a version at least this often during long editing |
| `SMTP_URL`, `SMTP_FROM` | none | Email. Off when `SMTP_URL` is not set. |
| `BACKUP_DIR` | none | Folder of backups to list on the Server page |
| `TRUST_PROXY` | `true` | Set to `false` when nothing sits in front of the server |
| `EXTRA_ORIGINS` | none | More web addresses that may call the server, separated by commas |
| `MIN_DESKTOP_VERSION` | `0.1.0` | Older desktop apps are asked to update |
| `AUTH_RATE_LIMIT` | `10` | Sign-in attempts per address per minute |

To see versions appear quickly while developing, add `VERSION_QUIET_MS=5000` to `.env`.

## Releases

1. Add the version and its changes at the top of `CHANGELOG.md`. They become the release notes.
2. Check that `main` passes on GitHub Actions, then push a tag:
   ```sh
   git tag v1.0.0 && git push origin v1.0.0
   ```
3. GitHub Actions builds the Mac app (Apple silicon and Intel) and the Windows app (x64 and Arm), and creates a **draft** release with the installers.
4. Download and try them, then publish the draft.

The apps are not signed with an Apple or Microsoft certificate yet, so both systems warn the first time someone opens one.

## When something goes wrong

| What you see | What to do |
| --- | --- |
| `role "postgres" does not exist` or `password authentication failed` | `DATABASE_URL` has the wrong user. See the table under [First run](#first-run). |
| `database "sangamark" does not exist` | Run `createdb sangamark`. |
| `ECONNREFUSED ...:5432` | PostgreSQL is not running. Start it, for example with `brew services start postgresql@16`. |
| The server says the database is newer than this version | You switched to an older branch. Go back, or recreate the database. |
| `EADDRINUSE` on 3000 or 5173 | Another copy is running. Stop it, or find it with `lsof -i :3000`. |
| Signed out after every restart | `SESSION_SECRET` is missing from `.env`. |
| "Too many attempts" while testing sign-in | Wait a minute, or raise `AUTH_RATE_LIMIT`. An email is locked for 15 minutes after 5 wrong passwords. |
| Tests fail with `permission denied to create database` | Use a PostgreSQL user that may create databases in `TEST_DATABASE_URL`. |
| The desktop app cannot find the server in development | Check that `pnpm dev` is running and `.env` has `EXTRA_ORIGINS=http://localhost:5174`. |
| macOS asks for your keychain password after rebuilding the app | Each local build has a new signature. Choose **Always Allow**, or delete the `dev.satheez.sangamark` items in Keychain Access. |
