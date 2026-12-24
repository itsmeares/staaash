---
title: Troubleshooting
description: Fixes for a drive that will not open, failed sign-ins, missing previews, a full disk and more.
---

Start with two commands. They answer most questions.

```console
docker compose ps
docker compose logs --tail 100 staaash worker db
```

`ps` shows which parts are running. `logs` shows the last lines each part wrote. Look for the word `error`.

## I cannot open Staaash

1. Run `docker compose ps`. `staaash_server`, `staaash_worker` and `staaash_postgres` should all be running.
2. Open `http://localhost:2113` on the same computer. If that works, the problem is the network between you and the server: the server address, a firewall, or the proxy.
3. If you set `STAAASH_PORT` in `.env`, use that port.
4. Behind a reverse proxy? Open the proxy address, not the port.

## The database will not start, or Staaash keeps restarting

- Before v2.2.0, `DB_PASSWORD` must use letters and numbers only. A `/`, `#` or `?` stops Staaash from starting.
- The database remembers the password from its first start. If you change `DB_PASSWORD` in `.env` later, the database keeps the old one, and Staaash cannot sign in to it. Put the old password back.
- Read the last lines of `docker compose logs db` and `docker compose logs staaash`.

## Sign-in or uploads fail behind a proxy

Staaash checks that the address in the browser matches the address it was called with. A proxy that changes the host, or two different addresses for the same drive, make requests fail on purpose.

- Use one address everywhere.
- Make sure the proxy passes on the original Host and says the visit was HTTPS.
- Compare against [Reverse Proxy](/docs/reverse-proxy/).

## "Too many wrong tries"

After five wrong tries, Staaash makes you wait before the next one: 1 minute, then 5, then 15, then 60 minutes for every wrong try after that. A right password starts the count over, and so does a day with no wrong tries. The same rule covers the sign-in page, **Change password** in Settings, share link passwords and the Locked PIN.

- A browser that signed in with your password before has its own count. Someone guessing your password somewhere else does not make your own browsers wait.
- Each share link has its own count.
- Wrong codes for two-step sign-in have their own count too. <mark>Coming in v2.3.0</mark>
- If you forgot your password, ask the owner to press you in **Admin → Users**, then **Reset password**. A new password ends the wait in every browser.

## A two-step code is always wrong

<mark>Coming in v2.3.0</mark> The codes depend on the time. When the clocks of the phone and the server are too far apart, no code fits. Turn on automatic time on both. Each code works once, so wait for the next one if you just used it. A recovery code works with any clock.

## The owner lost the phone for two-step sign-in

<mark>Coming in v2.3.0</mark> Sign in with a recovery code. If you do not have one, turn two-step sign-in off on the server, with your own email:

```bash
docker compose exec staaash node dist/server/two-step-off.mjs you@example.com
```

With the Windows server, in an administrator PowerShell and with the default folders:

```powershell
$staaash = 'C:\Program Files\Staaash Server'
& "$staaash\node\node.exe" --env-file=C:\ProgramData\Staaash\staaash.env "$staaash\app\web\dist\server\two-step-off.mjs" you@example.com
```

Your password alone signs you in then.

## Share links have the wrong address

Set `STAAASH_PUBLIC_URL` in `.env` to your public address, then run `docker compose up -d`. Links made after that use it. Links already sent keep their old address, so create a fresh share. See [Configuration](/docs/configuration/).

## Previews are missing

Thumbnails and video previews come from the worker.

1. Open admin **Jobs**. If it warns that no worker is online, run `docker compose logs worker` and `docker compose up -d`.
2. On the **Create preview files** row, press the failed count to see each failed run and whose file it was. A single broken video can fail without harming anything else.

## Staaash can't find its files

Staaash keeps a small hidden file named `.staaash` in your files folder. If it is gone and your files are not there either, the disk is most likely not connected. Staaash then closes, so nothing is saved in the wrong place. <mark>Coming in v2.3.0</mark>

1. Check that the disk is connected, and that you see your files in the folder that `UPLOAD_LOCATION` in `.env` names.
2. Restart Staaash, because Docker only looks for the disk when it starts:

   ```console
   docker compose restart staaash worker
   ```

   On a Windows server, run `Restart-Service StaaashWeb, StaaashWorker` instead.

The page goes away by itself when the files are back.

**The disk is lost, and you have a backup?** Set up a new Staaash and [restore the backup](/docs/backup-and-restore/).

**You want to go on without the old files?** Make an empty file named `.staaash` in the new files folder, then restart Staaash. Your old files stay in the list, but they can't be opened.

```console
sudo touch <your UPLOAD_LOCATION folder>/.staaash
```

:::caution
Only do this when you are sure that this is the right folder. New files are saved there from then on.
:::

## A file says "Content missing"

Staaash still knows the file, but its data is gone from the server's disk. The file stays in its folder, so you can bring it back. <mark>Coming in v2.3.0</mark>

1. If many files say this, check that the disk is connected and that the `library` folder is the right one. Do this before you delete any of them. When the files are back on the disk, open admin **Jobs** and run **Restore check**.
2. If the file is in the trash, restore it first. If you have a copy, upload it to the same folder with the same name. The file works again, and its share links, favorites and older versions stay.
3. If you have no copy, open **Details** and look for an older version to restore.
4. If the file is lost for good, move it to the trash.

## The disk is full

1. Open admin **Overview**. The **Space** panel shows who uses the space, and **Users** lists each person's size and limit.
2. Ask people to empty their trash. Trash is deleted for good after the cleanup time.
3. Add space on the disk, or move to a bigger disk. To move the library, follow the steps in [Configuration](/docs/configuration/).

:::caution[Do not free space by hand]
Do not delete files inside `library` yourself. Staaash tracks each file, and a hand delete leaves it confused.
:::

## Big uploads slow down after a few minutes

Many low-cost SSDs write fast only until a small fast area inside them fills, often after a few GB to a few tens of GB. After that, each write waits while the drive tidies up, and uploads can drop to a few tens of MB/s. Reading stays fast. Staaash has the drive save each piece of an upload before it accepts the next one, so a crash never loses a piece it already confirmed, and these drives feel that most.

To check, watch the disk during a long upload, for example with `iostat -x 2` on Linux or Task Manager on Windows. If the disk shows close to 100% busy while it writes only a little, the drive is the limit, not Staaash or your network. A drive that keeps its write speed fixes it: a regular hard drive (CMR, not SMR) or an SSD with its own memory chip (DRAM). Keeping the drive less full also helps.

## An upload stopped halfway

Unfinished uploads wait in a holding area and are cleaned up after a few hours. Try the upload again. If the same file keeps failing, check that the disk has space, and check the upload size limit under admin **Settings**, **Uploads**.

## The admin Overview shows a problem

| Line          | What to do                                                                                                                                                                            |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Database      | Check `docker compose logs db`.                                                                                                                                                       |
| Files volume  | The files folder is not writable. Check that the disk is mounted and has space.                                                                                                       |
| Worker        | Check `docker compose logs worker`, then `docker compose up -d`.                                                                                                                      |
| Disk space    | Free some space.                                                                                                                                                                      |
| Restore check | Files on disk do not match the database. Run it again from **Jobs** after a restore. If it still complains, keep everything as it is and ask for help.                                |
| Live updates  | Your proxy does not pass WebSockets on, so pages show changes only after a reload. See [Rules for any proxy](/docs/reverse-proxy/#rules-for-any-proxy). <mark>Coming in v2.3.0</mark> |

## A file says "Needs a storage check"

A move, rename or delete stopped halfway, and Staaash kept every byte instead of guessing. See [Storage Check](/docs/storage-check/).

## Health checks for monitoring

Two addresses answer without signing in, for tools like Uptime Kuma:

- `/api/health/live` answers 200 while the web app runs. Docker's health check uses it.
- `/api/health/ready` answers 200 when the database, the files folder and the worker are all fine. It answers 503 when one is not, when the last **Restore check** could not finish, or when a change needs a [Storage Check](/docs/storage-check/). Its reply lists which check failed.

A failed preview job or another background job does not make `ready` fail. Those show in admin **Jobs**.

## It broke after an update

1. Check the logs for the first error.
2. Check that `STAAASH_VERSION` in `.env` is the version you meant, and that `docker-compose.yml` is from the same release. After an update from 1.x, `Cannot find module '/app/dist/server/main.mjs'` in `docker compose logs staaash` means `STAAASH_VERSION` still names a 1.x version.
3. Restore your backup if you cannot fix it. See [Updating](/docs/updating/) and [Backup and Restore](/docs/backup-and-restore/).

## Asking for help

Ask in [GitHub Discussions](https://github.com/itsmeares/staaash/discussions). For a bug, open an issue with the Bug report form. Include:

- what you did and what you expected
- the Staaash version from admin **Overview**
- the last lines of `docker compose logs`

Do not paste passwords, your `.env` file, or private file names.
