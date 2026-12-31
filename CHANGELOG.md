# Changelog

See linked GitHub release notes for full details.

## [2.3.1](https://github.com/itsmeares/staaash/releases/tag/v2.3.1) - 2026-12-31

### ⚠️ Upgrade notes

- This release runs 1 database migration. You cannot go back to an older version without a backup. Back up your database and files together first.
- This release fixes a security issue. Update soon.

### ✨ New features

- _(files)_ Find damaged files and repair them from a backup (#963) by @itsmeares

### 🏎️ Performance

- _(files)_ Change big folders much faster, even while files arrive (#965) by @itsmeares
- _(trash)_ Empty a big trash much faster (#966) by @itsmeares

### 🐛 Bug fixes

- _(backups)_ Back up and restore on PostgreSQL 19 (#954) by @itsmeares
- _(files)_ Move big selections faster, and never get stuck on a taken name (#967) by @itsmeares
- _(files)_ Stop keeping files closed when a change can't finish (#961) by @itsmeares
- _(health)_ Let the files disk sleep while a monitoring tool checks Staaash (#962) by @itsmeares
- _(worker)_ Let the files disk sleep when nobody uses Staaash (#956) by @itsmeares

### 🔒 Security

- _(desktop)_ Stop old share links from opening a new folder on Linux (#959) by @itsmeares
- _(shares)_ Never send a file that took another one's path (#960) by @itsmeares

## [2.3.0](https://github.com/itsmeares/staaash/releases/tag/v2.3.0) - 2026-12-28

Staaash 2.3 edits Word, Excel and PowerPoint files in your browser, backs up your drive every night, and signs you in with a passkey. It also finds duplicates, lets people look through a folder and add to it with one link, and plays the phone videos your browser can't.

### ⚠️ Upgrade notes

- [Copy your database and files by hand](https://staaash.org/docs/copy-by-hand/) first. 12 database migrations run, and going back to 2.2 means putting that copy back.
- Replace your `docker-compose.yml` with the one from this release, and move your own lines to `compose.override.yml`. If a tool such as CasaOS manages it, import the new file.
- This release fixes security issues. Update soon.
- Folders in the trash from before Staaash 1.0 can't be restored or deleted anymore. Do that before you update.

### ✨ New features

- **Office files.** Create, open and edit Word, Excel and PowerPoint files in the browser, and fill in PDF forms.
- **Backups.** Copy the whole drive to other disks on a schedule, and restore it from the welcome page.
- **Passkeys and two-step sign-in.** Use your fingerprint or face, or add a code from an app.
- **Clean up space.** Find duplicates and your biggest files.
- **Share links.** Let people view a folder and upload to it, make several links for one folder, and open a link with a QR code.
- **Video and music player.** Music keeps playing in the corner, and phone videos the browser can't show get a copy that it can.
- **On your phone.** Add Staaash to the home screen, and share photos to it on Android.
- Copy files and folders, and see changes from other devices without a reload.
- Uploads wait when the connection drops, and then continue.
- The desktop app updates itself on Windows and with the Linux AppImage.

### 🏎️ Performance

- The first visit downloads far less, Home and search open faster, and the server uses less memory when it's idle.
- Many small files upload faster, and moves start at once.

### 🐛 Bug fixes

- An update that gets cut off continues on the next start.
- Large uploads no longer fail on servers in time zones ahead of UTC.
- Staaash closes when the disk with its files is missing, instead of saving to the wrong place.
- Names inside Locked stay hidden after you close it, in two rare cases.
- Menus show Ctrl shortcuts on Windows and Linux (#828) by @SaltGardenia
- Times are right on Windows servers outside UTC (#833) by @SaltGardenia

### 🔒 Security

- _(media)_ Keep video previews from opening other people's files (#947) by @itsmeares
- _(server)_ Stop downloads and live updates nobody is reading (#856) by @itsmeares

## [2.2.3](https://github.com/itsmeares/staaash/releases/tag/v2.2.3) - 2026-12-20

### 🐛 Bug fixes

- _(worker)_ Clear old storage change results only once (#823) by @itsmeares

## [2.2.2](https://github.com/itsmeares/staaash/releases/tag/v2.2.2) - 2026-12-16

### ⚠️ Upgrade notes

- This release fixes a security issue. Update soon.

### 🐛 Bug fixes

- _(desktop)_ Clear and solve the removed folder warning (#787) by @itsmeares
- _(docker)_ Leave the website out of the server image (#789) by @itsmeares

### 🔒 Security

- _(auth)_ Keep the return link after sign-in inside Staaash (#790) by @itsmeares

## [2.2.0](https://github.com/itsmeares/staaash/releases/tag/v2.2.0) - 2026-12-15

Staaash 2.2 adds a Locked folder, file versions, text editing in the browser and upload-only links. It also opens drive files in your desktop programs, lets the owner turn off or delete accounts, and previews RAW photos and 3D models.

### ⚠️ Upgrade notes

- Back up your database and files together first. 9 database migrations run, and going back to 2.1 means restoring that backup.
- Replace your `docker-compose.yml` with the one from this release. If a tool such as CasaOS manages it, import the new file.
- Update the desktop app to 2.2.0 too. A 2.1 app stops syncing with a 2.2 server.
- Before you set the new `STAAASH_USER`, follow [Run as your own user](https://staaash.org/docs/configuration/#run-as-your-own-user), or uploads fail.
- Older versions of a file count toward its owner's storage limit for 30 days. Admins can change that.
- Other sites and apps can no longer show Staaash inside a frame.

### ✨ New features

- **Locked folder.** Keep private files behind a PIN. It is not encryption.
- **File versions.** Replacing or editing a file keeps the old one for 30 days.
- **Text editing.** Edit text, Markdown, CSV and config files in the browser.
- **Upload-only links.** Let people send you files without an account.
- **Open on this computer.** Edit a drive file in a desktop program, and saves sync back.
- **Accounts.** The owner can turn off or delete an account.
- **Previews.** Open RAW, HEIC and TIFF photos, 3D models and G-code.
- Drop files onto a folder, rename the drive, and choose how long the trash keeps items.

### 🏎️ Performance

- Folders open faster, and so does selecting items in long lists.

### 🐛 Bug fixes

- An upload no longer shows an error when the worker finishes saving the file first.
- Saves finish when the server is busy, and a full disk gets a clear message.
- The database password can have any character.
- Dates follow your own time zone and clock.
- Desktop app: drive links open on Hyprland, Sway and i3.

### 🔒 Security

- After five wrong passwords or PINs, the next try has to wait.
- App pages block injected scripts and framing by other sites.

## [2.1.0](https://github.com/itsmeares/staaash/releases/tag/v2.1.0) - 2026-11-29

Staaash 2.1 finds the words inside your files, signs you in with your own identity provider, and lets AI apps and scripts use your drive with API keys.

### ⚠️ Upgrade notes

- Back up your database and files together first. 6 database migrations run, and going back to 2.0 means restoring that backup.
- Replace your `docker-compose.yml` with the one from this release, then run `docker compose up -d --remove-orphans`. The separate `migrate` service is gone.
- If a tool such as CasaOS manages your compose file, import the new one. If the server and worker stay at **Created**, follow the [update guide](https://staaash.org/docs/updating/#update).
- The worker reads the text in your existing files for search, which takes a while on a big library. Admins can turn scans off in **Settings, Search**.
- Admins can no longer pin a preview to keep it past cleanup.

### ✨ New features

- **Search inside files.** Find words in PDFs, Office files, EPUB books, text files and scans.
- **Single sign-on.** Sign in through an OIDC provider such as Pocket ID, Authentik, Authelia or Keycloak.
- **API keys and MCP.** Let AI apps and scripts use your drive, with keys you control.
- **New admin pages.** See what needs attention, and retry failed jobs.
- **Storage review.** The owner can settle file changes that Staaash could not finish safely.
- Desktop app: stop syncing one file, see what is waiting, and choose the theme and how many files sync at once.
- Try a release candidate at [demo.staaash.org/rc](https://demo.staaash.org/rc/).

### 🐛 Bug fixes

- Big folder moves, trashes and restores work on slow servers such as a Raspberry Pi.
- Browser uploads just under 100 MB no longer fail behind Cloudflare Tunnel.
- Desktop apps on a release candidate are offered the stable release.

## [2.0.0](https://github.com/itsmeares/staaash/releases/tag/v2.0.0) - 2026-11-20

Staaash 2.0 adds a desktop app that syncs folders, a new design for every screen, and a new web engine.

### ⚠️ Upgrade notes

- Back up your database and files together first. 19 database migrations run, and going back to 1.x means restoring that backup.
- Replace your `docker-compose.yml` with the one from this release. Keep your `.env`, and set `STAAASH_VERSION` in it to this release, or the server does not come up. If it says `latest`, run `docker compose pull` first.
- Another member's private file, folder, zip or share now answers 404 instead of 403.
- The settings for upload session limits, two preview sizes and video preview concurrency are gone.

### ✨ New features

- **Desktop app.** Sync folders with your drive on Windows, macOS and Linux.
- **New design.** Every screen is rebuilt, in light and dark, on desktop and phone.
- **New engine.** A Vite app on a Hono server replaces Next.js, with the public API described in `openapi.json`.
- **Windows server.** Run Staaash on Windows without Docker.
- **HTTPS.** An optional Caddy setup gets a certificate for your own domain.
- **Demo.** [Try Staaash](https://demo.staaash.org) in your browser before installing.
- Paste files to upload them, undo a move, and see shared folders as a photo gallery.
- Sign out your other devices from Settings.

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
