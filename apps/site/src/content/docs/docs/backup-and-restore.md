---
title: Backup and Restore
description: Back up to other drives on a schedule, and put a backup into a new Staaash.
---

Staaash is a drive. If its disk dies, your files are gone unless there is a copy on another disk. Staaash can make that copy on a schedule, and put it back into a new Staaash.

Keep one more copy somewhere else, such as a different building or an online storage service you trust. A fire or a thief takes every disk in the house.

## Back up on a schedule

<mark>Coming in v2.3.0</mark> Staaash copies your files, older versions, trash and database to one or more other drives. It is off until you turn it on.

1. Connect the drive to your server. It needs a format that lets backups share files: ext4, XFS, Btrfs, ZFS or NTFS. exFAT and FAT32 can't, so Staaash refuses them.
2. Make a folder on it for this Staaash. Each Staaash needs its own.
3. Add one line per drive under the `worker` in `docker-compose.yml`. The first part is your folder, and the last part is the name you see in Staaash:

   ```yaml title="docker-compose.yml"
   worker:
     volumes:
       - ${UPLOAD_LOCATION:-./library}:/data/files
       - /mnt/blue-drive/staaash:/backups/blue-drive
       - /mnt/garage/staaash:/backups/garage
   ```

   If you set `STAAASH_USER`, that user needs to own the folder.

4. Run `docker compose up -d`.
5. Open admin **Backups** and turn on the drives.

The first backup copies everything, so it takes a while. Staaash shows how much it needs, and doesn't start when it won't fit. After that it runs every night at 03:00. You can pick other days and times, or press **Back up now**.

Your drive stays open while it runs. Changes wait for a few seconds at the end, so the files and the database match.

On the Windows server installer, the drives go into `staaash.env`. See [Windows Server](/docs/windows-server/#back-up-to-another-drive).

### How much space it takes

Every backup looks like a full copy, but a file that didn't change is stored once on each drive, also after you rename or move it. So a new backup takes only what is new since the last one, plus a copy of the database.

A large file that changes every day, such as a virtual machine disk, is saved whole each time.

Staaash keeps the last 7 days, then one for each of 4 weeks and 6 months. You can change the numbers or keep only the newest. When a drive gets full, the oldest backups go first. The newest one always stays, and so does some free space: 25 GB, or a tenth of a small drive.

### When a drive is not there

The other drives still get their backup, and admin **Overview** says which one failed. If you plugged a drive in after Staaash started, restart the worker so it sees it:

```console
docker compose restart worker
```

### Get one file back

Look in **Trash** and in the file's **Versions** first. If it isn't there, open the backup drive. Each backup is a folder with its date as the name, and your files are inside `library`, in normal folders with their real names. Copy the file out and upload it.

Copy files out, but don't change or delete anything in there. Backups share their files.

:::caution[Keep the drive safe]
Backups are not encrypted. Anyone who holds the drive can read every file on it, also the ones in **Locked**, and the database with everyone's password hashes.
:::

Preview pictures and zip files are not in a backup. Staaash makes them again when it needs them.

## Restore a backup

<mark>Coming in v2.3.0</mark> A backup goes into a new, empty Staaash. A drive you already use never offers it, so it can't write over your files.

1. [Install](/docs/installation/) Staaash of the same version as the backup or a newer one, with an empty `library` folder. Stop before step 4 there and don't create an account.
2. Add the line for the backup drive as above, and run `docker compose up -d`.
3. Open Staaash. On the welcome page, press **Restore from a backup** instead of making an account.
4. Pick a backup and press **Restore**.

Staaash checks every file while it copies. You can close the page. If the power goes out, it goes on where it stopped. The backup itself is only read.

When it is done, sign in with your old email and password. Then:

- Everyone signs in again in their browser. Desktop apps and API keys that existed at the time of the backup work again. If you removed one after that, remove it again.
- Desktop apps keep files that are newer than the backup and upload them again. An app older than v2.3.0 updates itself first.
- A check of all files starts by itself. If something is missing or damaged, admin **Maintenance** lists it.
- Backups go on with the same settings when the drive has the same name.

Settings from your `.env` file, such as `STAAASH_PUBLIC_URL` and single sign-on, are not in the backup. Keep a copy of that file too.

Try it once on a spare computer before you need it. A backup you never tried is only a hope.

:::caution[Moving to a Windows disk]
A server on Linux keeps names that Windows can't use, such as `notes: day 1.txt` or `aux.js`. Those files can't be restored onto the Windows server installer or onto an exFAT or NTFS drive. Rename them in the drive before you move. Trash keeps the old names, so restore and rename the ones you want to keep, then empty Trash.
:::

## Copy by hand

You can also copy everything yourself while Staaash is stopped, for example before an update. Two folders, always together:

- `library` holds your uploaded files and their older versions.
- `postgres` holds the database. It remembers file names, folders, people and share links.

A backup with only one of them is not complete. Files without the database lose their names and folders. A database without the files has names that point to nothing.

Keep a copy of your `.env` file with them. The database only opens with the `DB_PASSWORD` it was made with. Store it somewhere safe, because it is a secret.

These are the default names. If you changed `UPLOAD_LOCATION` or `DB_DATA_LOCATION` in your `.env` file, back up those folders instead. Copy the whole `library` folder, including its hidden and temporary folders. Unfinished changes keep their safety copies there.

### Make the copy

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

### Practice with the copy

Practice on a spare computer, never over your real install.

:::danger[A new folder is not enough]
`docker-compose.yml` always uses the project name `staaash` and the same container names, so a practice copy on the same computer takes over your real install. If you have only one computer, stop the real install first with `docker compose down` in its folder, and start it again when you are done.
:::

1. Make a new empty folder. Copy in `docker-compose.yml` and `.env` from your real install. Do not start anything yet. In the copied `.env`, set `UPLOAD_LOCATION=./library` and `DB_DATA_LOCATION=./postgres`, so the practice copy never touches your real files.
2. Put your backed-up `library` and `postgres` folders where `UPLOAD_LOCATION` and `DB_DATA_LOCATION` point.
3. Start it with `docker compose up -d`, and sign in as the owner.
4. Open admin **Jobs** and run **Restore check**. It compares the files on disk with what the database remembers.
5. Open a folder, download an old file, upload a small one, and open a share link if you use them.

If something fails, keep the restored copy as it is and do not use it as your main copy. Ask in [GitHub Discussions](https://github.com/itsmeares/staaash/discussions).

### Put the copy back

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
