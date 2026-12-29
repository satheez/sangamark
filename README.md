<h1>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/brand/logo-dark.svg">
    <img src="docs/brand/logo-light.svg" alt="Sangamark" height="64">
  </picture>
</h1>

**Write Markdown documents together, on your own server.** Sangamark works like Google Docs: folders, a familiar editor, several people typing at once, sharing, comments and version history. Your documents stay on a server your team runs, and you can take any of them out as a plain `.md` file.

Use it in the browser, or in the Mac and Windows apps, which also work offline.

Website: https://satheez.dev/apps/sangamark/

![Two people editing a release checklist at the same time, with their names shown at their cursors](docs/images/editor.png)

**Set it up:** [for your team](#run-it-on-a-server) · [try it on your computer](#try-it-on-your-computer) · [change the code](docs/DEVELOPMENT.md)

## What you can do

**Write together.** Everyone's cursor shows with their name, and changes merge as you type. The toolbar covers headings, lists, checklists, tables, links, images and code, so nobody needs to know Markdown.

**Keep things in order.** Put folders inside folders and drag things where they belong. Import `.md` files, and restore anything from Trash for 30 days.

**Share what you choose.** New documents are private. Share a document or a whole folder with people, groups or everyone, as Viewer, Commenter or Editor.

![The share window for a folder, listing who has access and what they can do](docs/images/sharing.png)

**Talk about it.** Comment on any piece of text, mention people with @, and get notified in the app, on your desktop or by email.

![A comment thread next to the text it is about](docs/images/comments.png)

**Go back in time.** Versions save by themselves. See what changed in each one, give important ones a name, and restore any of them. The Changes tab shows who did what.

![An earlier version with the added text highlighted](docs/images/history.png)

**Work offline.** The Mac and Windows apps keep the documents you open on your computer, encrypted. Write on a plane, create new documents, and everything is sent and merged when you are back online.

![The Mac app working offline](docs/images/mac-app.png)

<details>
<summary><strong>More details</strong></summary>

**Sharing**
- Sharing a folder shares everything in it. Mark a folder as restricted to stop access coming down from the folders above.
- "Anyone on this server with the link" can be turned on for each document.
- Owners can stop editors from sharing further, and can hand a document to someone else.
- Changing someone's role works at once, even while they have the document open.
- Admins manage people and the server, but cannot open other people's private documents.

**Versions**
- A version saves after a few quiet minutes, every 30 minutes during long editing, and when everyone leaves the document.
- Restoring saves the current text first, so you can always go back.
- Named versions are kept forever. Others are kept for 30 days, then one a day for a year.

**When two people change the same thing offline**
- Text edits from both sides are merged.
- For renames, the last one wins. For moves, the first one wins and the other person is told.
- A document someone deleted while you were editing it comes back in a **Recovered** folder.
- If you lost access in the meantime, your changes stay on your computer under **Not synced**, ready to save as `.md`.

**Security**
- Passwords are stored with Argon2. Two-step sign-in with an authenticator app is optional for each person.
- An email is locked for 15 minutes after 5 wrong passwords.
- The apps keep sign-ins in the macOS Keychain or Windows Credential Manager.
- Admins get a server page with storage, backups and a searchable log of sign-ins and changes.

</details>

It follows your computer's light or dark setting:

![The editor in dark mode](docs/images/dark.png)

## Run it on a server

You need a Linux server with [Docker](https://docs.docker.com/engine/install/) and a domain name that points to it.

**1. Get the code and create your settings file**

```sh
git clone https://github.com/satheez/sangamark.git
cd sangamark/deploy
cp .env.example .env
```

**2. Fill in three values in `.env`**

| Setting | What to put |
| --- | --- |
| `DOMAIN` | Your address, for example `docs.example.com` |
| `POSTGRES_PASSWORD` | A new password. Make one with `openssl rand -hex 24`. |
| `SESSION_SECRET` | A long random text. Make one with `openssl rand -base64 48`. |

To send notifications by email, also set `SMTP_URL` and `SMTP_FROM`.

**3. Start it**

```sh
docker compose up -d --build
```

**4. Open `https://<your domain>`** and create the admin account. The HTTPS certificate is set up for you.

**5. Add your team** under **Members**, and give each person their email and first password.

### Back up

```sh
./backup.sh                                   # saves documents and images into backups/
./restore.sh backups/sangamark-<date>.dump    # replaces everything with that backup
docker compose --profile backup up -d         # backs up every night and keeps 14 days
```

Copy the `backups` folder to another machine regularly.

### Update

```sh
git pull
docker compose up -d --build
```

Make a backup first. The database updates itself when the new version starts.

## Try it on your computer

With [Docker Desktop](https://www.docker.com/products/docker-desktop/), follow the steps above with `DOMAIN=localhost`, then open https://localhost. Your browser warns about the certificate the first time, which is expected on your own computer.

Without Docker, follow the [development setup](docs/DEVELOPMENT.md#first-run). It takes Node.js, pnpm and PostgreSQL.

## Mac and Windows apps

Download the app from the [releases page](https://github.com/satheez/sangamark/releases/latest):

| Your computer | File |
| --- | --- |
| Mac (Apple silicon or Intel, macOS 11 or later) | `Sangamark_…_universal.dmg` |
| Windows 10 or 11, 64-bit | `Sangamark_…_x64-setup.exe` |
| Windows on Arm | `Sangamark_…_arm64-setup.exe` |

The app isn't signed with a paid Apple or Microsoft certificate, so your computer warns you the first time:

- **Mac:** open the `.dmg` and drag Sangamark to Applications. Open it and close the warning, then go to **System Settings → Privacy & Security** and choose **Open Anyway**.
- **Windows:** if SmartScreen appears, choose **More info**, then **Run anyway**.

When the app opens, enter your team's address (the one you use in the browser) and sign in. Signing out removes the offline copy from that computer.

## For developers

[**Development setup**](docs/DEVELOPMENT.md) covers running it locally, how the parts fit together, common tasks, tests, every setting, releases and fixes for common problems.

Built with TypeScript, React, Tiptap and Yjs on the web, Fastify and PostgreSQL on the server, and Tauri for the desktop apps.

## License

[MIT](LICENSE)
