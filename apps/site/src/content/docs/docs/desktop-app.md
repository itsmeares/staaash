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

## Updates

On Windows and Linux, the app downloads new versions by itself. It installs one when you quit the app, or right away when you press **Restart to update**. On macOS, the app tells you a new version exists, and **Download** opens its release page.

In the app's settings, under **Updates**:

- **Check now** looks for a new version right away.
- **Channel** picks which releases to follow. **Automatic** follows release candidates only while you run one, so a test version moves back to stable releases once the stable one is out. **Stable** never offers release candidates. **Release candidates** always offers them.

If the app will not connect, check the address and read [Troubleshooting](/docs/troubleshooting/).
