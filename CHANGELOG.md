# Changelog

See linked GitHub release notes for full details.

## [2.1.0](https://github.com/itsmeares/staaash/releases/tag/v2.1.0) - 2026-11-29

Staaash 2.1 finds the words inside your files, signs you in with your own identity provider, and lets AI apps and scripts use your drive with API keys.

### ⚠️ Upgrade notes

- Back up your database and files together before upgrading. This release runs 6 database migrations. Going back to 2.0 means restoring that backup.
- `docker-compose.yml` changed. Download it from this release and replace your old one. The separate `migrate` service is gone: the server updates the database when it starts, and the worker waits for it. Remove the old container with `docker compose up -d --remove-orphans`.
- If a tool manages your compose file for you, such as CasaOS, import the new `docker-compose.yml` instead of only changing the version. If an update already left the server and worker at **Created**, run `docker update --restart=no staaash-migrate-1`, wait until it shows as exited, then run `docker start staaash_server staaash_worker`.
- `example.env` has new `OIDC_*` settings for single sign-on. Your `.env` keeps working without them.
- After the upgrade, the worker reads the text in your existing files for search, a little at a time. A big library takes a while. By default it also reads scanned PDFs on servers with 2 or more CPU cores. Admin **Settings, Search** shows the progress and can turn scans off.
- Admins can no longer pin a preview to keep it past cleanup. Previews rebuild from the original file when someone opens them.

### ✨ New features

- **Search inside files.** Search finds the words inside PDFs, Office and OpenDocument files, EPUB books, text files and web pages, and shows the matching words under each result. The worker can also read scanned PDFs and pictures, in 31 languages.
- **Single sign-on.** Sign in through an OIDC provider such as Pocket ID, Authentik, Authelia or Keycloak. Connect an existing account in Settings, invite people with a link, or let a first sign-in make an account. A provider group can decide who is an admin, and passwords can be turned off.
- **API keys and MCP.** Make a key in **Settings, Signed in** for an AI app or a script. A key can be read-only, kept to one folder, and end after 30, 90 or 365 days. AI apps connect through `/mcp` to search, read and change files.
- **New admin pages.** Every admin page has the same layout. Overview lists what needs attention. Jobs explains each run in a plain sentence and retries failed ones. A new Maintenance page holds storage changes and the restore check. Changes to a user wait for Save.
- **Storage review.** When Staaash cannot tell whether a move, rename, trash, restore or upload finished, it still stops and keeps every byte. It now fixes the cases with only one safe answer by itself, and the owner gets a review page for the rest.
- Desktop app: stop syncing one file from Activity, and sync it again from Folders.
- Desktop app: see which files are waiting to sync, in the order they start or biggest first, and stop any of them.
- Desktop app: choose light or dark, and how many files sync at once.
- Desktop app: a paused upload resumes without reading the part already sent again.
- Try a release candidate in your browser at [demo.staaash.org/rc](https://demo.staaash.org/rc/) before it comes out.

### 🐛 Bug fixes

- The server and worker start after an update whatever restart setting your compose file uses.
- Big folder moves, renames, trashes and restores work on slow servers such as a Raspberry Pi, and emptying a trash that holds a folder of more than 32,767 files works.
- Browser uploads just under 100 MB no longer fail behind Cloudflare Tunnel. Files of 32 MB and up now upload in pieces.
- Desktop apps on a release candidate are offered the stable release.
- The demo asks before it switches an open tab to a new release, instead of signing you out.

## [2.0.0](https://github.com/itsmeares/staaash/releases/tag/v2.0.0) - 2026-11-20

Staaash 2.0 adds a desktop app that syncs folders, a new design for every screen, and a new web engine.

### ⚠️ Upgrade notes

- Back up your database and files together before upgrading. This release runs 19 database migrations, and four of them remove columns. Going back to 1.x means restoring that backup.
- `docker-compose.yml` changed. Download it from this release and replace your old one. Keep your own `.env` and set `STAAASH_VERSION` in it to this release. With the old version left there, the new file starts the old server and it does not come up. If it says `latest`, run `docker compose pull` before `docker compose up -d`. Migrations now run in their own `migrate` service before the server and worker start.
- Another member's private file, folder, zip or share now answers 404 instead of 403.
- Upload session limits are fixed at 32 per user and 128 per server, and their admin settings are gone. Two preview size settings and the video preview concurrency setting are gone too.

### ✨ New features

- **Desktop app.** Sync folders between your computer and your drive on Windows, macOS and Linux. Choose two-way, download only or upload only, leave out subfolders, and see speed and time left. Conflicting versions are both kept, and deletes go to the trash on both sides.
- **New design.** The drive, admin, settings and sign-in are rebuilt, in light and dark, on desktop and phone. Every page uses one list with list and grid views, and phones get a bottom bar and a swiping viewer.
- **New engine.** A Vite app on a Hono server replaces Next.js. The public API is described in `openapi.json` and only gains routes and fields within 2.x.
- **Windows server.** Run Staaash on Windows 10, 11 or Server 2019 and newer without Docker. The installer sets up the web app, worker and PostgreSQL as Windows services.
- **HTTPS.** An optional Caddy setup gets a certificate for your own domain.
- **Demo.** [Try Staaash](https://demo.staaash.org) in your browser before installing.
- One transfers menu for uploads, zips and downloads, with speed and time left.
- Paste a screenshot or copied file into a folder to upload it.
- Move with a folder picker, and undo the move.
- Folder links show photos as a gallery.
- Sign out your other devices from Settings.
- Empty a large trash in the background, and change folders with thousands of items reliably.
- Big files upload in 32 MB pieces and are read once instead of twice when they finish.
- The owner can turn thumbnails and smaller video copies on and off separately.

### 🔒 Security

- Private HTML and SVG files no longer run scripts when opened.

## [1.2.1](https://github.com/itsmeares/staaash/releases/tag/v1.2.1) - 2026-10-23

### Security

- Updated Node to 24.22.1 to reject certificate keys affected by the eMudhra certificate compromise and include other upstream security fixes.

## [1.2.0](https://github.com/itsmeares/staaash/releases/tag/v1.2.0) - 2026-10-06

This release applies two database migrations at startup. Back up the database and uploaded files together before upgrading.

### Added

- Native Linux ARM64 container images alongside AMD64.

### Changed

- Refreshed the workspace, admin, authentication, onboarding, and public sharing interfaces with shared components and consistent themes.
- File Properties now opens beside the file list.
- Dates now render in the viewer's time zone.

### Fixed

- Impossible storage operations and over-quota direct uploads no longer leave accounts blocked by unfinished mutations.
- Cancelled media preview jobs settle correctly, older generation attempts cannot overwrite newer ones, and previews respect the maximum height setting.
- Archive status polling stops on rejected responses.
- Browser-generated client IDs work on plain HTTP deployments.
- Text remains readable across surfaces in both themes.
- Date rendering no longer causes hydration errors when browser and server time zones differ.

### Maintenance

- Updated dependencies and tooling, refreshed documentation, and added ARM64 smoke tests and UI regression coverage.

## [1.1.1](https://github.com/itsmeares/staaash/releases/tag/v1.1.1) - 2026-09-11

### Fixed

- Direct uploads larger than 10 MB no longer fail.

## [1.1.0](https://github.com/itsmeares/staaash/releases/tag/v1.1.0) - 2026-09-10

### Added

- Upload folders from the folder picker or by drag and drop, including nested files and directories.
- Configurable upload-staging retention from Admin settings or `UPLOAD_STAGING_RETENTION_HOURS`.
- Separate controls for media preview generation during uploads, first views, and sharing.

### Changed

- Resumable uploads now show checksum preparation and verification states.
- Video delivery and media preview generation use less unnecessary work.

### Fixed

- Bootstrap sessions no longer become invalid after a server restart.
- Multipart uploads authenticate before request bodies are read and reject oversized direct uploads earlier.
- Private namespace authorization now applies to media derivatives and archive status metadata.
- Archive polling handles denied access and failed requests more clearly.
- Rename fields place the cursor before file extensions.

## [1.0.4](https://github.com/itsmeares/staaash/releases/tag/v1.0.4) - 2026-09-06

### Fixed

- Concurrent file and folder moves are queued safely.
- Folder navigation and recovery behave better while a move is in progress.
- Staaash now shows a storage-unavailable page when storage operations cannot proceed.

## [1.0.3](https://github.com/itsmeares/staaash/releases/tag/v1.0.3) - 2026-09-05

### Changed

- Resumable upload chunks stream directly to disk instead of being buffered in memory.
- Concurrent chunk writes are coordinated and return a retryable response when a chunk is busy.

### Security

- Updated `fast-uri` to a patched release.

## [1.0.2](https://github.com/itsmeares/staaash/releases/tag/v1.0.2) - 2026-09-02

### Fixed

- Production Docker images now include the SWC helper modules required by the Next.js standalone output.

### Maintenance

- Updated pnpm and `mysql2`.

## [1.0.1](https://github.com/itsmeares/staaash/releases/tag/v1.0.1) - 2026-09-01

### Fixed

- Update-available state no longer remains stale after an upgrade.
- Concurrent storage mutations retry instead of failing unnecessarily.

### Security

- Updated vulnerable transitive dependencies to patched releases.

## [1.0.0](https://github.com/itsmeares/staaash/releases/tag/v1.0.0) - 2026-08-01

The first stable release of Staaash.

### Files and folders

- Upload, create folders, preview, download, rename, move, search, favorite, trash, restore, and permanently delete files.
- Download selected files or folders as generated ZIP archives.

### Uploads and media

- Resume interrupted uploads instead of starting them over.
- Enforce per-user storage quotas and manage temporary upload capacity.
- Generate media previews in the background through the worker.
- View images, audio, video, PDFs, and text files in the browser.

### Sharing and users

- Share files and folders with expiring links, optional passwords, download controls, media previews, and revocation.
- Manage multiple users with owner and admin roles, per-user storage limits, temporary passwords, required password changes, and session controls.

### Operations and recovery

- Monitor health, storage, background jobs, update status, and reconciliation from the admin area.
- Recover interrupted file moves, renames, trash operations, and restores through a durable PostgreSQL mutation journal.

### Deployment

- Run the complete stack with Docker Compose, PostgreSQL 18, and local app-managed storage.
- Support Linux AMD64 containers. Native ARM64 images were not published in this release.
