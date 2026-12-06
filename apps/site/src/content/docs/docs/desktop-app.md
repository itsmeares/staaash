---
title: Desktop App
description: Keep folders on Windows, macOS or Linux in sync with your drive.
---

The desktop app keeps folders on your computer in step with folders in your drive. It lives in the tray, near the clock. A file you save in a synced folder goes to your drive. A file that changes in your drive comes to your computer.

It needs a Staaash server version 2.0 or newer.

## Download

Open the [releases page](https://github.com/itsmeares/staaash/releases), pick the newest release, and download the file for your system from **Assets**:

| System  | File                                            |
| ------- | ----------------------------------------------- |
| Windows | `.exe` installer (x64 or ARM64)                 |
| macOS   | `.dmg` (one file for Intel and Apple chips)     |
| Linux   | `.AppImage`, `.deb` or `.rpm` (x86_64 or ARM64) |

The installers are not code signed yet, so your computer may stop the first launch:

- **Windows:** if you see "Windows protected your PC", press **More info**, then **Run anyway**.
- **macOS:** open **System Settings**, then **Privacy & Security**, and press **Open Anyway**.

## Connect to your drive

1. Open the app and type your **Server address**, for example `drive.example.com`.
2. Press **Sign in with browser**, and approve this computer in the browser that opens. If your drive uses [single sign-on](/docs/single-sign-on/), sign in there with its button first.
3. Pick the folders to sync.

## Pick a sync mode

- **Two-way.** Changes go both ways.
- **Download only.** Your computer gets what is in the drive. Nothing goes back.
- **Upload only.** Your computer sends files up. Nothing comes down.

:::note[Coming in v2.2.0]
Locked is not in v2.1.
:::

When something you sync goes into [Locked](/docs/using-the-drive/#locked) on the drive, two-way and download-only folders treat it as deleted and move the computer's copy to your computer's trash. An upload-only folder keeps its copy and never uploads it again.

A v2.2.0 server needs desktop app v2.2.0 or newer. An older app stops syncing and asks you to update, because it would upload a file you moved into Locked back into **Files**.

Under **Files to skip** you can leave out names you do not want to sync, one per line. `*` matches any text and `?` one character. System files such as `.DS_Store` and `Thumbs.db` are always skipped.

To stop syncing one file, such as a big video that is uploading, press the **X** next to it in **Activity**. Both copies stay as they are. To drop a file before it starts, open **N more files waiting**. It lists the next files to sync, and **Biggest** puts the largest first. Under **Folders**, **N skipped** lists every file and folder left out, and **Sync again** brings one back. To stop without the question, tick **Don't ask again**, or turn off **Ask before you stop syncing a file** in Settings.

Use the tray menu to pause for 1 hour, 1 day, 1 week, or until you resume. The settings also have limits for upload and download speed and for free space on your computer.

The app starts in the tray when you log in. On Hyprland, add `exec-once = staaash --hidden` to your config for the same.

**Theme**, under **General**, picks **System**, **Light** or **Dark** for the app. The drive window follows the theme set in your account instead. **Files at once**, under **Speed**, sets how many files upload and download at the same time, from 1 to 20. The default is 4. Files up to 10 MB upload four times as many at once, up to 32. More helps with many small files and uses more memory.

## Open files from the drive

:::note[Coming in v2.2.0]
Opening files from the drive is not in a stable release yet.
:::

In the drive, choose **Open on this computer** from a file's **⋯** menu, or click it at the top of an open file. The file opens in the program your computer uses for that type, and every save goes back to the drive. The first time, the browser asks to open Staaash Desktop. The desktop app must be signed in to the same drive and account.

- If the file is in a two-way synced folder and up to date, that copy opens, and it syncs as usual.
- Otherwise the app downloads a copy into its **open files** folder. Each save goes up as the file's new content, and the drive keeps the one before as an [older version](/docs/using-the-drive/#older-versions).
- If the file changed in the drive while it was open, your save goes next to it as a copy with this computer's name in it. Later saves go to that copy.
- If the file was deleted in the drive, your save goes back into its folder as a new file, or at the top of **Files** if the folder is gone too.
- If the file went into Locked, your changes stay on this computer and never go up.
- Saves made while the computer is offline or the app is closed go up once the app can reach the drive. The app tries again every minute.
- If a file grows past 127 MB while you work on it, the app says it's too big to save from here. Your changes stay in the open files folder. Upload the file in the browser instead.

Files in Locked, programs and scripts such as `.exe` and `.sh` files, and files over 127 MB don't open this way. Phones don't have the button.

Under **Opened from the drive** in Settings, **Show** opens the folder, **Change…** picks another place for it, and **Clear now** moves the copies the drive already has to your computer's trash. The app does the same by itself a week after a copy was last opened or saved. It never removes a copy with changes the drive doesn't have yet, or one that Office or LibreOffice still has open. Signing out moves the copies the drive has to the trash. The rest stay, and their changes go up when you sign in to the same account again.

## Updates

On Windows and Linux, the app downloads new versions by itself. It installs one when you quit the app, or right away when you press **Restart to update**. On macOS, the app tells you a new version exists, and **Download** opens its release page.

In the app's settings, under **Updates**:

- **Check now** looks for a new version right away.
- **Channel** picks which releases to follow. **Automatic** follows release candidates only while you run one, so a test version moves back to stable releases once the stable one is out. **Stable** never offers release candidates. **Release candidates** always offers them.

If the app will not connect, check the address and read [Troubleshooting](/docs/troubleshooting/).
