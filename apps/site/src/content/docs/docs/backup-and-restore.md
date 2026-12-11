---
title: Backup and Restore
description: Back up your files, database and .env together, and practice a restore.
---

Staaash is not a backup system. It is a drive. If the disk dies, or you delete the wrong folder, your files are gone unless you have a backup.

## What to back up

Two folders, always together:

- `library` holds your uploaded files, and from v2.2.0 their older versions.
- `postgres` holds the database. It remembers file names, folders, people and share links.

A backup with only one of them is not complete. Files without the database lose their names and folders. A database without the files has names that point to nothing.

Keep a copy of your `.env` file with them. The database only opens with the `DB_PASSWORD` it was made with, and `.env` holds that password and your other settings. Store it somewhere safe, because it is a secret.

These are the default names. If you changed `UPLOAD_LOCATION` or `DB_DATA_LOCATION` in your `.env` file, back up those folders instead.

Copy the whole `library` folder, including its hidden and temporary folders. Unfinished changes keep their safety copies there.

Preview pictures and zip files do not need special care. Staaash can rebuild them. Your original files cannot be rebuilt.

On the Windows server installer, the steps are different. See [Windows Server](/docs/windows-server/).

:::caution[Moving to a Windows disk]
From v2.2.0, a server on Linux keeps names that Windows can't use, such as `notes: day 1.txt` or `aux.js`. Those files can't be restored onto the Windows server installer or onto an exFAT or NTFS drive. Rename them in the drive before you move. Trash keeps the old names, so restore and rename the ones you want to keep, then empty Trash.
:::

## Make a backup

Stop everything first, so no file changes while you copy.

1. Stop the web app:

   ```console
   docker compose stop staaash
   ```

2. Give the worker a minute to finish unfinished changes. Then check that none are left:

   ```console
   docker compose exec -T db sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB"' <<'SQL'
   SELECT status, count(*) FROM "StorageMutation"
   WHERE status IN ('prepared', 'running', 'retrying', 'metadata_committed', 'finalizing')
   GROUP BY status;
   SQL
   ```

   Run it again until it prints `(0 rows)`. A change that says **Needs review** in admin **Maintenance** is not in this list. Leave it as it is, and read [Storage Check](/docs/storage-check/).

   On Windows with Docker Desktop, run this in WSL or Git Bash.

3. Stop the worker:

   ```console
   docker compose stop worker
   ```

   Run the check from step 2 once more, because the worker may have started a cleanup job. If it prints any rows, run `docker compose start worker` and go back to step 2.

4. Stop the database and everything else, including Caddy if you use the HTTPS setup:

   ```console
   docker compose stop
   ```

5. Check that nothing is running:

   ```console
   docker compose ps --status running
   ```

   The list must be empty.

   :::danger[Never copy a running database]
   A copy of the `postgres` folder made while the database runs is broken, even if it looks fine.
   :::

6. Copy both folders (`library` and `postgres`) and your `.env` file to your backup place. Copy them in the same session, so they match.

7. Start Staaash again:

   ```console
   docker compose up -d
   ```

Keep more than one copy. A good start is one copy on another disk in the same house, and one copy somewhere else, such as a different building or an online storage service you trust.

## Practice a restore

A backup you never tried is only a hope. Practice on a spare computer, never over your real install.

:::danger[A new folder is not enough]
`docker-compose.yml` always uses the project name `staaash` and the same container names, so a practice copy on the same computer takes over your real install. If you have only one computer, stop the real install first with `docker compose down` in its folder, and start it again when you are done.
:::

1. Make a new empty folder. Copy in `docker-compose.yml` and `.env` from your real install. Do not start anything yet. In the copied `.env`, set `UPLOAD_LOCATION=./library` and `DB_DATA_LOCATION=./postgres`, so the practice copy never touches your real files.
2. Put your backed-up `library` and `postgres` folders where `UPLOAD_LOCATION` and `DB_DATA_LOCATION` point.
3. Start it with `docker compose up -d`, and sign in as the owner.
4. Open admin **Jobs** and run **Restore check**. It compares the files on disk with what the database remembers.
5. Open a folder, download an old file, upload a small one, and open a share link if you use them.

If something fails, keep the restored copy as it is and do not use it as your main copy. Ask in [GitHub Discussions](https://github.com/itsmeares/staaash/discussions).

## Restore for real

Do this in your real install's folder, with the `.env` that belongs to the backup.

1. Stop everything:

   ```console
   docker compose down
   ```

2. Rename the current `library` and `postgres` folders, for example to `library.old` and `postgres.old`. Do not delete them until the restore works.
3. Copy the backed-up `library` and `postgres` folders to where `UPLOAD_LOCATION` and `DB_DATA_LOCATION` point.
4. If `DB_PASSWORD` in `.env` is not the one from the backup, put the backed-up `.env` back.
5. Start it with `docker compose up -d`, sign in as the owner, and run **Restore check** in admin **Jobs**.
6. When your files look right, you can delete the `.old` folders.

Backups only work with the version that made them, or a newer one. To go back to an older version, restore a backup made before you updated. See [Updating](/docs/updating/).
