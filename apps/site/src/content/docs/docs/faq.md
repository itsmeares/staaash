---
title: FAQ
description: Short answers about Windows, the phone app, where files live, backups and moving to another computer.
---

## Does it work on Windows?

Yes. Use Docker Desktop and follow [Installation](/docs/installation/). You can also install the server without Docker. See [Windows Server](/docs/windows-server/).

## Is there a phone app?

Not yet. It is on the [roadmap](/roadmap/). Until then, open Staaash in your phone's browser. The pages fit a small screen, and you can [put it on your home screen](/docs/using-the-drive/#on-your-phone). <mark>Coming in v2.3.0</mark> For syncing folders there is a [Desktop App](/docs/desktop-app/) for Windows, macOS and Linux.

## Where are my files stored?

On your server's disk, in the `library` folder by default. Inside it, each person has a folder, and their files sit in normal folders with their real names. Do not rename, move or delete anything in there by hand. Staaash keeps track of every change, and a hand edit leaves it confused. You can look and copy for a backup.

## Is Staaash a backup?

Not by itself. If the disk dies or you delete a file for good, it is gone. Turn on backups to another drive in admin <mark>Coming in v2.3.0</mark>, or copy both the `library` and `postgres` folders by hand. See [Backup and Restore](/docs/backup-and-restore/).

## How do I move to another computer?

These steps are for Docker. On the Windows server installer, use the backup and restore steps in [Windows Server](/docs/windows-server/).

1. Make a backup as in [Backup and Restore](/docs/backup-and-restore/).
2. Copy `docker-compose.yml`, `.env` and the backed-up `library` and `postgres` folders to the new computer. If you use the HTTPS setup, copy `compose.https.yml` and `Caddyfile` too.
3. Make `UPLOAD_LOCATION` and `DB_DATA_LOCATION` in `.env` point to where you put the copied folders. If they sit next to `docker-compose.yml`, that is `./library` and `./postgres`.
4. Run `docker compose up -d` there, and open the admin **Jobs** screen to run **Restore check**.

## Can other people use my drive?

Yes. The owner invites them. Each person gets a private space and, if you want, a storage limit. See [User Management](/docs/user-management/).

## Does Staaash email people?

No. When you invite someone, Staaash shows you a password once, and you send it to them.

## How do I get deleted files back?

Open **Trash** in the sidebar. Files stay there for 30 days by default, then are deleted for good.

## How do I get an older version of a file back?

Open the file's details and look under **Versions**. A replaced file keeps its old content there for 30 days by default. See [Older versions](/docs/trash-and-versions/#older-versions).

## Something is wrong

See [Troubleshooting](/docs/troubleshooting/).
