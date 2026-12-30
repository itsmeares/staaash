---
title: Back up and restore
description: Copy your whole drive to another disk every night, get one file back, or restore everything.
---

If the disk with your files dies, they're gone unless there's a copy on another one. Staaash can copy your whole drive to a second disk every night, and it keeps the last 7 backups, so you can also go back a few days.

## Set it up

The backup drive has to be formatted as ext4, XFS, Btrfs, ZFS or NTFS. exFAT and FAT32 won't work.

1. Make a folder on the drive, such as `/mnt/backup/staaash`. If you set `STAAASH_USER`, that user has to own it.
2. Next to `docker-compose.yml`, make a file called `compose.override.yml`:

   ```yaml
   services:
     worker:
       volumes:
         - /mnt/backup/staaash:/backups/blue-drive
   ```

   `blue-drive` is the name you'll see in Staaash. Add a line for each extra drive.

3. Run `docker compose up -d`.
4. In the admin area, open **Backups** and turn the drive on.

Don't put the line in `docker-compose.yml` itself, because the next update replaces that file. Docker reads `compose.override.yml` without being told, unless you use our HTTPS setup. In that case, add it to the end of `COMPOSE_FILE` in `.env`:

```dotenv
COMPOSE_FILE=docker-compose.yml,compose.https.yml,compose.override.yml
```

The Windows server keeps its backup folders in `staaash.env` instead. [Set that up here](/docs/windows-server/#back-up-to-another-drive).

The first backup copies everything, so it can take hours on a big drive. After that, one runs every night at 3:00 and only new and changed files take up space. You can keep using Staaash while it runs, and pick other days or times on the same page.

<mark>Coming in v2.3.1</mark> Each backup also reads a part of your files and a part of the copies again, so everything is checked once in 28 backups. If a file went bad on your disk, the good copy from the backup takes its place, and the damaged one stays as an older version. A file that another program changed is left alone and says [Damaged](/docs/troubleshooting/#a-file-says-damaged).

## What a backup doesn't cover

Your `.env` file isn't in it, so keep a copy of that somewhere safe.

Backups aren't encrypted either. Anyone who gets hold of the drive can open every file on it, including the ones in Locked.

And a drive that sits next to your server won't survive the same fire or burglary. Keep one more copy in another building if you can.

## When a backup fails

Admin **Overview** tells you which drive failed. The other drives still get their backup.

If you plugged the drive in after Staaash started, restart the worker so it can see it:

```console
docker compose restart worker
```

A full drive usually sorts itself out, because Staaash deletes the oldest backups to make room. It never deletes the newest one, and it leaves 25 GB free, or a tenth of the drive if it's smaller than 250 GB.

## Get one file back

Try **Trash** and the file's older versions first. If it isn't there, open the backup drive. Each backup is a folder named after its date, with your files in normal folders under `library`. Copy the one you need and upload it again.

Don't edit anything on the backup drive. Backups share the files that didn't change between them, so an edit in one changes the others too.

## Restore everything

A backup only goes into a new, empty Staaash, so it can't overwrite files you still have. The new one has to be the same version as the backup, or newer.

1. [Install Staaash](/docs/installation/), but don't create an account.
2. Connect the backup drive as above.
3. Open Staaash, press **Restore from a backup** and pick one. A click anywhere else on that first page starts a new drive. If that happens, reload the page.

You can close the page while it works. If the power goes out, it carries on from where it stopped.

Afterwards, sign in with your old email and password. Everyone has to sign in again in their browser, while desktop apps and API keys keep working. That includes any you deleted after the backup was made, so delete those again.

Staaash then checks every file and lists anything missing or damaged under admin **Maintenance**.

Moving from Linux to Windows? Rename files Windows can't store, such as `notes: day 1.txt`, before you make the backup. Look in Trash too, because files there keep their old names.

Try a restore before you need one, but on a spare computer. On the same one, the new Staaash would take over your real one.

## Copy by hand

You can also stop Staaash and [copy the folders yourself](/docs/copy-by-hand/). You need that to go back to a version before v2.3.0, or if your backup drive is exFAT.
