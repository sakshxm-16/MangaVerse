# MangaVerse

MangaVerse is a server-rendered manga discovery and reading app powered by the [MangaDex API](https://api.mangadex.org). Browse titles, organize a personal library, and continue reading from where you left off.

## Features

- Discover and search MangaDex titles, including manga, manhwa, and manhua.
- Browse title details and read available chapters.
- Create an account, verify your email address, and manage your profile and preferences.
- See your active sessions, sign out other devices, and delete your account.
- Save titles to built-in or custom bookmark folders, synced to your account.
- Get an email notice when your password or email address changes.
- Resume a title at the next unread chapter.
- View new-chapter alerts and control them by bookmark folder.
- Customize the site with themes and reader display settings.
- Contact the site owner through the contact form.

## Tech stack

- Node.js and Express
- EJS templates and client-side JavaScript
- SQLite for accounts, sessions, and account preferences
- MangaDex API for catalog, cover, and chapter data
- Nodemailer for contact and password-reset email

## Requirements

- Node.js **22.13 or newer**
- npm
- Network access to the MangaDex API

## Run locally

From this directory:

```sh
npm ci
```

Create a local environment file as `.env`.

### Environment variables

| Variable | Purpose |
| --- | --- |
| `PORT` | Optional server port; defaults to `6307`. |
| `APP_BASE_URL` | Optional public base URL for links in reset, verification, and security emails. When set in production, it overrides the request origin. When unset, links use the current request origin. |
| `TRUSTED_HOSTS` | Optional comma-separated hostnames (wildcard subdomains such as `*.example.com` are allowed) that may be used for links from the request origin. Loopback hosts are always trusted. Required in production when `APP_BASE_URL` is unset. |
| `SESSION_SECRET` | Secret used to sign session-related tokens. Required in production. |
| `TRUST_PROXY` | Number of reverse proxies in front of the app, or a proxy address list such as `loopback`. Leave it unset when clients connect directly, so `X-Forwarded-For` is ignored. Set it to `1` behind one reverse proxy. |
| `DATABASE_PATH` | Optional SQLite database path; defaults to `data/mangaverse.sqlite`. |
| `SMTP_HOST` | SMTP server host for contact and password-reset email. |
| `SMTP_PORT` | SMTP server port; defaults to `587`. |
| `SMTP_SECURE` | Set to `true` when the SMTP server requires a secure connection from the start. |
| `SMTP_USER` / `SMTP_PASS` | SMTP authentication credentials. |
| `SMTP_FROM` | Sender address used for outgoing email. |
| `COVER_CACHE_MAX_MB` | Maximum disk space for cached cover images in MB; defaults to `200`. Set to `0` to turn the cache off. |
| `SESSION_CLEANUP_INTERVAL_MS` | How often expired sessions and tokens are removed; defaults to one hour. |

Email delivery is unavailable until SMTP is configured. For production, set a strong `SESSION_SECRET` and either a public HTTPS `APP_BASE_URL` or `TRUSTED_HOSTS`.

Then start the app:

```sh
npm start
```

Open [http://localhost:6307](http://localhost:6307). Set `PORT` in `.env` to use a different port.

## Data storage

The app creates its SQLite database automatically. The `data/` directory, `.env`, and `node_modules/` are excluded from Git.

Account data and account preferences are stored in SQLite. When you are signed in, bookmarks, custom bookmark folders, reading history, reading progress, and notifications are saved to your account in SQLite and synced across devices. Each sync save carries a version number. If another browser saved first, the older save is rejected so it cannot overwrite newer data. Guests can still use these features, but their data stays in that browser's local storage.

Cover images from MangaDex are cached in `cover-cache/` next to the SQLite database. The cache removes the oldest files when it reaches `COVER_CACHE_MAX_MB`.

## Tests, health check, and backups

Run the automated tests with a temporary database:

```sh
npm test
```

The server exposes a health check at `GET /healthz`. It returns `{"status":"ok"}` when the server and database are ready.

Back up the SQLite database with:

```sh
npm run backup
```

Backups are written to `data/backups/`, and the 7 newest backups are kept. The script limits the backup folder to owner access and each backup file to owner read/write. Run this on a schedule on your host. For example, this cron line makes a backup every day at 03:00:

```cron
0 3 * * * cd /path/to/mangaverse && npm run backup >> data/backup.log 2>&1
```

Backup files hold emails, password hashes, session hashes, and synced account data. Keep them private. Copy them to storage outside this server, encrypt them there, and test a restore now and then. Restrict the backup log too.

## Security settings

These settings add protection from outside attacks:

- Rate limits apply to sign-in, registration, email resend, password reset, the contact form, wrong current-password checks, profile picture uploads, sync saves, public catalog pages, MangaDex API lookup, and cover images.
- Edit forms use a CSRF token. The token cookie is `HttpOnly`, and multipart uploads are checked for a same-origin request before the body is parsed.
- In production, cookies use the `__Host-` prefix and the `Secure` flag. The app also sends HSTS and `upgrade-insecure-requests`.
- Email links use `APP_BASE_URL` when it is set. Without it, links use the request origin only for trusted hosts, so a spoofed `Host` header cannot change where a reset or verification link points. In production, requests with an untrusted host are rejected when `APP_BASE_URL` is unset.
- Oversized or unreadable request bodies return `413` or `400` instead of `500`.
- Redirect targets reject control characters, and external chapter links accept only `http` and `https` addresses.
- Cover images must match the expected file signature, and the server sets the content type from the file extension.
- The password reset reply waits a short minimum time for every valid email address, so response time does not show if an account exists.

## Go live checklist

The app is ready to run on a host that keeps the SQLite database file. Before you deploy:

1. Set `NODE_ENV=production`. Without it, Secure cookies, the `__Host-` prefix, HSTS, the HTTPS check, and `upgrade-insecure-requests` are off.
2. Set a long random `SESSION_SECRET`.
3. Set `APP_BASE_URL` to your public `https://` address, or leave it unset and set `TRUSTED_HOSTS` to your public hostnames so links follow the current request host.
4. Set `TRUST_PROXY=1` when one reverse proxy sits in front of the app. Leave it unset when clients connect directly. A wrong value lets clients spoof their IP address and bypass rate limits.
5. Set the `SMTP_*` values so verification, reset, and security notice emails can be sent.
6. Keep `data/` on a disk that survives restarts, and run `npm run backup` on a schedule. Follow the backup notes above.
7. Open `/healthz` after deploy. It must return `{"status":"ok"}`.
8. Run the app as a dedicated non-root user. Give that user write access only to `data/` and the log files it needs.
9. Add request-size and connection limits at the reverse proxy as a second layer. For example, cap request body size there and set a per-IP connection limit.
10. If the app is in a private preview or not ready for users, block public access at the proxy until the checklist is complete.

## Project structure

```text
.
├── app.js                # Express server, routes, and SQLite setup
├── scripts/
│   └── backup-db.js      # SQLite backup script
├── tests/                # Automated HTTP tests
├── public/
│   ├── scripts/          # Client-side behavior
│   └── styles/           # Site styles
├── views/                # EJS pages and shared partials
├── data/                 # Runtime SQLite database and backups (created automatically)
└── package.json
```

## Content and attribution

Catalog and chapter data are provided by MangaDex. Manga and chapter content remain subject to MangaDex availability, its terms, and the rights of their respective creators and credited scanlation groups. MangaVerse is an independent reader interface and is not affiliated with MangaDex.

## Hosting note

MangaVerse is a Node.js server application and needs a host that can run Node.js and preserve its SQLite database. GitHub Pages can display this README, but it cannot run the application server.
