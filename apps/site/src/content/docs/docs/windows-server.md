---
title: Windows without Docker
description: Install the Staaash server on Windows with one installer, update it and find its files.
---

One installer sets up Staaash and its database as Windows services. It needs 64-bit Windows 10, 11, or Windows Server 2019 or newer.

It can't read scanned papers for search. If you need that, use Docker.

## Install

1. Download `Staaash-Server-<version>-win-x64.exe` from the [latest release](https://github.com/itsmeares/staaash/releases/latest). The one called `Desktop` is the sync app.
2. Run it as an administrator. It isn't code signed yet, so Windows may say it protected your PC. Click **More info**, then **Run anyway**.
3. Choose a data folder on a drive with room for your files. The other choices are fine as they are.
4. When it's done, your browser opens. Create the owner account there.

The installer asks if other devices may connect. If you say yes, it opens the web port in Windows Firewall. The database is never opened.

## Where things are

By default the data folder is `C:\ProgramData\Staaash`:

| Folder or file | What's in it                              |
| -------------- | ----------------------------------------- |
| `files`        | Your files                                |
| `postgres`     | The database                              |
| `logs`         | Logs from Staaash, the database and setup |
| `staaash.env`  | Settings, including the database password |

In `staaash.env` you can set `STAAASH_PUBLIC_URL`, `BACKUP_FOLDERS` and the [single sign-on settings](/docs/single-sign-on/#all-settings). The file lists them for you, so you only remove the `#` in front of one and fill it in.

The other `DB_*`, `STAAASH_*` and `COMPOSE_*` settings from Docker do nothing here. Updates put `PORT` and `UPLOAD_LOCATION` back to what you chose in the installer, so don't change those in the file. Updates also remove notes you add to it.

After you change a setting, restart Staaash in an administrator PowerShell:

```powershell
Restart-Service StaaashWeb, StaaashWorker
```

## Turn on HTTPS

Install [Caddy for Windows](https://caddyserver.com/docs/install#windows) and put this in a `Caddyfile` next to `caddy.exe`:

```txt title="Caddyfile"
drive.example.com {
	reverse_proxy 127.0.0.1:2113
}
```

Then set `STAAASH_PUBLIC_URL=https://drive.example.com` in `staaash.env` and restart Staaash. Any [other proxy](/docs/reverse-proxy/#your-own-proxy) works too.

## Back up to another drive

1. Make a folder on an NTFS drive, such as `E:\Staaash backups`.
2. Other people who use this computer could read every file in it. Close it to them in an administrator PowerShell:

   ```powershell
   icacls 'E:\Staaash backups' /inheritance:r /grant:r '*S-1-5-20:(OI)(CI)M' '*S-1-5-18:(OI)(CI)F' '*S-1-5-32-544:(OI)(CI)F'
   ```

3. Add the folder to `staaash.env`. Put a semicolon between folders if you have more than one:

   ```txt title="staaash.env"
   BACKUP_FOLDERS='E:\Staaash backups;F:\Staaash backups'
   ```

4. Run `Restart-Service StaaashWorker`, then turn the drive on in admin **Backups**.

The rest works [the same as on Docker](/docs/backup-and-restore/).

## Update

[Back up](/docs/backup-and-restore/), read the release's upgrade notes, and run the newer installer. It keeps your files, settings and port.

It won't install an older version over a newer one. If you need to go back, follow [these steps](/docs/updating/#go-back-to-an-older-version).

## Uninstall

Uninstall it like any other app. Your data folder stays, so delete that yourself if you don't want the files anymore.

## Something went wrong

**Setup failed.** Read `logs\setup.log` in the data folder, fix the cause and run the same installer again.

**Staaash didn't start.** The newest files in `logs` say why. `StaaashWeb` is the web app, `StaaashWorker` the background jobs, and `logs\postgres` the database.

**A rename or move says the folder is busy.** Another program has a file in it open, often antivirus. Staaash tries again by itself.

<mark>Coming in v2.3.1</mark> Staaash leaves the folder as it is and tells you a file is open. Rename or move it again once that program or download is done.

**An upload says the name is taken, but it isn't.** To Windows, `Photo.jpg` and `photo.jpg` are the same name.

## Install from a script

```console
Staaash-Server-<version>-win-x64.exe /S /DATA=D:\Staaash /PORT=2113 /ACCOUNT=NetworkService /FIREWALL=1
```

`/FIREWALL=0` leaves the firewall alone. `/ACCOUNT=LocalSystem` lets Staaash open anything on the computer, so only use it if you know why you need it.

| Exit code | Meaning                                                          |
| --------- | ---------------------------------------------------------------- |
| `0`       | Installed and running                                            |
| `2`       | Installed, but it didn't start                                   |
| `3`       | A newer version is already installed. Nothing changed.           |
| `4`       | The data folder has another PostgreSQL version. Nothing changed. |
| Other     | Setup failed. See `logs\setup.log`.                              |
