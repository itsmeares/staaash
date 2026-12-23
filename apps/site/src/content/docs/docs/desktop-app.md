---
title: Desktop App
description: Keep folders on Windows, macOS or Linux in sync with your drive.
---

The desktop app keeps folders on your computer in step with folders in your drive. It lives in the tray, near the clock. A file you save in a synced folder goes to your drive. A file that changes in your drive comes to your computer.

It needs a Staaash server version 2.0 or newer.

![The desktop app sending files to the drive](../../../../../../design/Screenshots/desktop-light.jpg)
![The desktop app sending files to the drive](../../../../../../design/Screenshots/desktop-dark.jpg)

## Download

- [Download for Windows](/download/windows) (x64)
- [Download for macOS](/download/macos) (Intel and Apple chips)
- [Download for Linux](/download/linux) (x86_64 AppImage)

The [latest release](https://github.com/itsmeares/staaash/releases/latest) also has the ARM64 installers and the `.deb` and `.rpm` packages.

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

When something you sync goes into [Locked](/docs/locked/) on the drive, two-way and download-only folders treat it as deleted and move the computer's copy to your computer's trash. An upload-only folder keeps its copy and never uploads it again.

A v2.2.0 server needs desktop app v2.2.0 or newer, because an older app would upload a file you moved into Locked back into **Files**. An older app stops syncing right away and asks you to update the next time it opens. If its update button does nothing, download the app from the [releases page](https://github.com/itsmeares/staaash/releases).

Under **Files to skip** you can leave out names you do not want to sync, one per line. `*` matches any text and `?` one character. System files such as `.DS_Store` and `Thumbs.db` are always skipped.

To stop syncing one file, such as a big video that is uploading, press the **X** next to it in **Activity**. Both copies stay as they are. To drop a file before it starts, open **N more files waiting**. It lists the next files to sync, and **Biggest** puts the largest first. To stop without the question, tick **Don't ask again**, or turn off **Ask before you stop syncing a file** in Settings.

### What doesn't sync

When files stay out of sync, **Activity** shows one line, such as "3 files can't sync · 160 links skipped". **Review** opens the list. **N not syncing** next to a folder in **Folders** opens the same list for that folder. It has three parts:

- **Can't sync** shows each file with the reason and its folder, such as a name the server refuses or a file this computer can't read. The **⋯** menu has **Show in folder**, or **Rename on the server** for a file only the server has, and **Stop syncing**.
- **Stopped by you** lists the files and folders you stopped. **Sync again** brings back a file you stopped.
- **Links**, also called symlinks, are counted per folder. The app never copies them, so they stay on this computer only.

When only links are skipped, the line in **Activity** has an **×** that hides it. It comes back when more links appear. The links stay listed under **N not syncing** in **Folders**.

A server on Linux keeps names that Windows can't use, such as `notes: day 1.txt`, `aux.js` or a name that ends in a dot. The server checks its disk when it starts. When the disk can't hold these names, as on the Windows server installer or an exFAT drive, the server refuses them, and they show under **Can't sync**. A Windows computer can't hold these names either, so it lists them under **Can't sync** with **Rename on the server**.

Use the tray menu to pause for 1 hour, 1 day, 1 week, or until you resume. The settings also have limits for upload and download speed and for free space on your computer.

The app starts in the tray when you log in. On Hyprland, add `exec-once = staaash --hidden` to your config for the same.

**Theme**, under **General**, picks **System**, **Light** or **Dark** for the app. The drive window follows the theme set in your account instead. **Files at once**, under **Speed**, sets how many files upload and download at the same time, from 1 to 20. The default is 4. Files up to 10 MB upload four times as many at once, up to 32. More helps with many small files and uses more memory.

## Open files from the drive

In the drive, choose **Open on this computer** from a file's **⋯** menu, or click it at the top of an open file. The file opens in the program your computer uses for that type, and every save syncs back to the drive. The first time, the browser asks to open Staaash Desktop. The desktop app must be signed in to the same account.

- If a two-way synced folder holds the file, that copy opens. The app syncs it first if the drive has a newer version.
- If an upload-only folder holds the file and its copy matches the drive, that copy opens.
- Otherwise the app syncs the file into its **open files** folder, inside the same folders it has in the drive, such as `Work/Q4/report.docx`. Only files you opened sync there.
- Each save goes up as the file's new content, and the drive keeps the one before as an [older version](/docs/trash-and-versions/#older-versions).
- If the file changed in the drive and on this computer, both are kept, as in synced folders. Your copy gets a name with this computer's name in it, and the drive's version keeps the real name.
- A rename or move in the drive moves the copy too. If the file is deleted in the drive, the copy goes to your computer's trash, unless you changed it. Then your version goes back up as a new file.
- Deleting a copy from the open files folder only closes it. The file stays in the drive.
- Renaming or moving a copy inside the open files folder takes it out of sync. The file in the drive doesn't change. Rename files in the drive instead.
- Big files take a while to download. The app says so, and the file opens when it's here.

Files in Locked, and programs and scripts such as `.exe` and `.sh` files, don't open this way. Phones don't have the button. While sync is paused, files don't open.

Under **Opened from the drive** in Settings, **Show** opens the folder, and **Change…** moves it, with the copies in it, into a new `Staaash open files` folder inside the folder you pick. **Clear now** moves copies whose changes are all in the drive to your computer's trash. The app does the same by itself a week after a copy was last opened or saved. It never removes a copy with changes the drive doesn't have yet. On Windows, a copy another program has open may stay until that program closes it. Signing out also moves copies whose changes are all in the drive to the trash. The rest stay, and their changes go up when you sign in to the same account again.

## Updates

On Windows and Linux, the app downloads new versions by itself. **Restart to update** installs one right away. On Linux, and on Windows before v2.3.0, quitting the app installs it too.

On Windows and with the AppImage, the app also installs a downloaded version by itself. It does this when it starts, or after 5 minutes with no Staaash window open and no files syncing. If your server needs a newer app, it installs as soon as the download is done. DEB and RPM ask for your password to install, so they wait for you to quit or press the button. <mark>Coming in v2.3.0</mark>

On macOS, the app tells you a new version exists, and **Download** opens its release page.

In the app's settings, under **Updates**:

- **Check now** looks for a new version right away.
- **Channel** picks which releases to follow. **Automatic** follows release candidates while you run one or your server does, so a test version moves back to stable releases once the stable one is out. **Stable** never offers release candidates. **Release candidates** always offers them.

If the app will not connect, check the address and read [Troubleshooting](/docs/troubleshooting/).
