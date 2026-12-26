---
title: Update
description: Move to a new version, check that it works, and go back if it doesn't.
---

## Before you update

1. Make a backup. In admin **Backups**, press **Back up now** and wait until it's in the list.
2. Read **Upgrade notes** in the [release](https://github.com/itsmeares/staaash/releases). If you skip versions, read the notes of those too.

You need that backup to go back, because a new version can change the database in a way the old one can't read.

## Update

On Windows without Docker, run the newer installer and you're done. With Docker:

1. In `.env`, set the new version:

   ```dotenv
   STAAASH_VERSION=vX.Y.Z
   ```

2. Download the new `docker-compose.yml` from the release and replace yours. If you use the HTTPS files, replace `compose.https.yml` and `Caddyfile` too.
3. Run:

   ```console
   docker compose pull
   docker compose up -d
   ```

If you changed anything in `docker-compose.yml`, such as lines for backup drives, move it to a file called `compose.override.yml` first. Updates never touch that one.

With CasaOS or another app that manages the file for you, import the new `docker-compose.yml` there. Changing only the version isn't enough.

## Check that it worked

Admin **Overview** should show the new version, and nothing should be red. Then open a file and upload a small one.

If Staaash doesn't start, read the first error in `docker compose logs staaash`. [Troubleshooting](/docs/troubleshooting/#it-broke-after-an-update) has the common ones.

## Go back to an older version

:::caution[Don't only change the version number]
The old version may not be able to read the new database. You have to put back the backup from before the update.
:::

With a backup made in admin **Backups**, for v2.3.0 and newer:

1. Run `docker compose down`.
2. Rename the `library` and `postgres` folders, for example to `library.old` and `postgres.old`.
3. Set `STAAASH_VERSION` to the old version, and put back the `docker-compose.yml` of that release.
4. Run `docker compose up -d`, open Staaash, and [restore the backup](/docs/backup-and-restore/#restore-everything) from the welcome page.

With folders you copied yourself, [put the copy back](/docs/copy-by-hand/#put-the-copy-back) and set the old version before you start.

Delete the `.old` folders when you've checked that everything is there.

### On Windows without Docker

1. Uninstall Staaash Server. Your data folder stays.
2. Rename the data folder, for example to `Staaash old`.
3. Install the older version with the usual data folder, and don't create an account.
4. Copy your own settings, such as `BACKUP_FOLDERS`, from the old `staaash.env` to the new one. Leave the new `DATABASE_URL` as it is.
5. Run `Restart-Service StaaashWeb, StaaashWorker`, open Staaash and restore the backup.

If you copied the data folder yourself, put that copy in place in step 2 and run the older installer. Skip the rest.

## Test versions

Releases marked **Pre-release** are for testing. Staaash only tells you about them if you already run one, or if you set **Channel** to **Release candidates** in admin **Settings**, **Updates**.

## Coming from version 2.0

Docker may warn about an orphan container called `migrate`. Newer versions don't need it. Run `docker compose up -d --remove-orphans` once.
