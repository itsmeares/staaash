---
title: Troubleshooting
description: Fixes for a drive that won't open, failed sign-ins, missing files, a full disk and more.
---

Two commands answer most questions:

```console
docker compose ps
docker compose logs --tail 100 staaash worker db
```

The first shows what's running. In the second, look for the first `error`. On Windows without Docker, read the newest files in the `logs` folder instead.

## Staaash doesn't open

Try `http://localhost:2113` on the server itself. If that works, Staaash is fine, and a firewall, the proxy or the address is in the way.

If `staaash_server` keeps restarting, it's usually the database password. The database keeps the one from the first start, so put the old one back in `.env`.

## Sign-in or uploads fail behind a proxy

Staaash refuses requests when the address in your browser isn't the one the proxy passes on. Check the [rules for any proxy](/docs/reverse-proxy/#rules-for-any-proxy), and open your drive at one address only.

## "Too many wrong tries"

After five wrong passwords or PINs you have to wait: 1 minute, then 5, then 15, then an hour each time. The right one starts the count over.

If you forgot your password, the owner can [reset it](/docs/user-management/#reset-a-password). That also ends the wait.

## A two-step code is always wrong

The codes depend on the time. Turn on automatic time on both your phone and the server. Each code also works only once, so wait for the next one.

## The owner lost the phone for two-step sign-in

Use a recovery code. If you don't have one, turn it off on the server with your own email, and sign in with your password:

```bash
docker compose exec staaash node dist/server/two-step-off.mjs you@example.com
```

On Windows without Docker, in an administrator PowerShell:

```powershell
$staaash = 'C:\Program Files\Staaash Server'
& "$staaash\node\node.exe" --env-file=C:\ProgramData\Staaash\staaash.env "$staaash\app\web\dist\server\two-step-off.mjs" you@example.com
```

## Share links have the wrong address

Set `STAAASH_PUBLIC_URL` in `.env` and run `docker compose up -d`. New links use it. For links you already sent, copy and send them again.

## Staaash can't find its files

The disk with your files most likely isn't connected. Staaash closes until it's back, so nothing gets saved in the wrong place.

1. Check that the disk is connected and your files are in the folder from `UPLOAD_LOCATION`.
2. Docker only looks for the disk when it starts, so restart it:

   ```console
   docker compose restart staaash worker
   ```

   On Windows without Docker, run `Restart-Service StaaashWeb, StaaashWorker`.

If the disk is dead, [restore a backup](/docs/backup-and-restore/#restore-everything).

To start over without the old files, put an empty file called `.staaash` in the new folder and restart. The old names stay in the list, but won't open.

```console
sudo touch <your UPLOAD_LOCATION folder>/.staaash
```

:::caution
Only do this if you're sure it's the right folder. New files are saved there from then on.
:::

## A file says "Content missing"

Staaash knows the file, but it isn't on the disk anymore. If many files say this, check the disk first and don't delete anything. When it's back, run **Restore check** in admin **Jobs**.

If it's only one file and you have a copy, upload it to the same folder with the same name. Its share links and older versions stay. Without a copy, look for an older version under **Details**.

## A file says "Damaged"

<mark>Coming in v2.3.1</mark> The file on the disk isn't the one that was saved anymore. The disk may be failing, or another program changed the file. Staaash notices this when someone downloads it, during a restore check, or [during a backup](/docs/backup-and-restore/#set-it-up). It may still open, and you can download it as it is.

Press **Damaged**, then **Check again**. Staaash reads the file once more, and the mark goes away if it's fine. If it isn't, and the newest backup on a connected drive has a good copy, that copy takes its place. The damaged one stays under **Details** as an older version.

Without a backup, upload a good copy to the same folder and choose **Replace**. If many files say this, check the disk.

## A file says "Needs a storage check"

A move, rename or delete stopped halfway, and Staaash kept everything instead of guessing. [Here is what to do](/docs/storage-check/).

## Previews are missing

Open admin **Jobs**. If it says no worker is online, run `docker compose up -d` and read `docker compose logs worker`. If the worker is fine, the **Create preview files** row shows what failed, and you can press **Retry**.

A failed preview never harms the file itself.

## Pages don't update by themselves

If **Live updates** says **Can't connect** in admin **Overview**, your proxy doesn't pass on WebSockets. The [proxy rules](/docs/reverse-proxy/#rules-for-any-proxy) show how to fix that.

## The disk is full

Admin **Overview** shows who uses the most. Ask people to empty their trash and [clean up space](/docs/using-the-drive/#clean-up-space), or [move the files](/docs/configuration/#upload_location) to a bigger disk.

Don't delete anything in `library` yourself. Staaash would still list those files.

## Uploads fail or get slow

If the same file always fails, it may be over the limit in admin **Settings**, **Uploads**, or the disk is full.

If big uploads start fast and slow down after a few GB, it's often a cheap SSD. Those have a small fast part, and once it's full they get very slow. Run `iostat -x 2` during an upload. If the disk is 100% busy while it writes only a little, that's the reason. A hard drive or an SSD with its own memory (DRAM) doesn't have this problem.

If they're only slow at home, [your files may go out to the internet and back](/docs/reverse-proxy/#slow-uploads-at-home).

## It broke after an update

Check that `STAAASH_VERSION` and `docker-compose.yml` are from the same release. If you can't find the cause, [go back to the older version](/docs/updating/#go-back-to-an-older-version).

`Cannot find module '/app/dist/server/main.mjs'` means `STAAASH_VERSION` still has a 1.x number.

## Watch it with Uptime Kuma

`/api/health/ready` answers 200 when everything works and 503 when the database, the files folder or the worker has a problem, or a change needs a storage check. The answer says which one. `/api/health/live` only tells you if the web app runs.

<mark>Coming in v2.3.1</mark> A change that needs a storage check keeps the answer at 200, because the rest of your files work. To hear about it, look for `STORAGE_RECOVERY_REQUIRED` under `operational` in the answer.

## Ask for help

Post in [GitHub Discussions](https://github.com/itsmeares/staaash/discussions), or open a bug report. Say what you did and what you expected, and add your version and the last lines of the log. Leave out passwords, your `.env` and private file names.
