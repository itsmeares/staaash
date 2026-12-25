---
title: Desktop app
description: Keep folders on Windows, macOS or Linux in sync with your drive, and open drive files in your own programs.
---

The desktop app keeps folders on your computer and in your drive the same. It sits in the tray, next to the clock.

![The desktop app sending files to the drive](../../../../../../design/Screenshots/desktop-light.jpg)
![The desktop app sending files to the drive](../../../../../../design/Screenshots/desktop-dark.jpg)

## Download

- [Windows](/download/windows)
- [macOS](/download/macos), for Intel and Apple chips
- [Linux](/download/linux), as an AppImage

ARM64, `.deb` and `.rpm` versions are on the [releases page](https://github.com/itsmeares/staaash/releases/latest).

The app isn't code signed yet, so your computer may warn you the first time. On Windows, press **More info**, then **Run anyway**. On a Mac, open **System Settings**, **Privacy & Security** and press **Open Anyway**.

## Connect it

Type your drive's address, press **Sign in with browser** and approve the computer there. Then pick the folders to sync, and how:

- **Two-way** sends changes in both directions. A file you delete on one side goes to the trash on the other.
- **Download only** brings files to your computer and sends nothing back.
- **Upload only** sends files to your drive and brings nothing down.

If a file changed in both places, you keep both. Your copy gets the computer's name added to it.

You can pause syncing from the tray, and set speed limits in the app's settings. To leave out some files, add names like `*.tmp` under **Files to skip**.

## Files that don't sync

**Activity** says how many files can't sync. Press **Review** to see each one and why.

- **The name doesn't work on Windows.** Linux allows names like `notes: day 1.txt` and Windows doesn't. **Rename on the server** fixes it.
- **You stopped it.** The **X** next to a file in **Activity** does that. Press **Sync again** to bring it back.
- **It's a link.** Links to other files (symlinks) are never synced.

## Open files from the drive

You don't have to sync a file to work on it. Right-click it in the browser and choose **Open on this computer**. It opens in your usual program, and each time you save, the drive gets the new version.

The app has to be signed in to the same account, and sync can't be paused.

The file sits in the app's **open files** folder while you work. Don't rename it there, because it would stop syncing. If you delete it there, the one in your drive stays. A week after you last used it, the app removes the copy by itself, but never one with changes the drive doesn't have yet.

Programs, scripts and files in Locked can't be opened this way.

## Updates

On Windows and with the AppImage, the app updates itself when it starts, or when it has nothing to do. The `.deb` and `.rpm` versions wait until you quit or press **Restart to update**, because they need your password. On a Mac you get a message and install it yourself.

If the app is too old for your server, it stops syncing and asks for an update. When its button does nothing, get the new version from the [releases page](https://github.com/itsmeares/staaash/releases/latest).

## Start with your computer

The app starts by itself when you log in. On Hyprland, add this to your config:

```ini
exec-once = staaash --hidden
```
