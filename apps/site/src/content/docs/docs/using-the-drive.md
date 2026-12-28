---
title: Using the drive
description: Add and sort files, get deleted ones back, free up space and keep private things behind a PIN.
---

Drag files or whole folders onto the page to upload them, or press **New**. You can also copy files on your computer and paste them into a folder with <kbd>Ctrl</kbd> <kbd>V</kbd>.

![The Files page in grid view](./images/drive-files-light.png)
![The Files page in grid view](./images/drive-files-dark.png)

Right-click anything to rename, move, copy, share or download it. On a phone, use the **⋯** button. A copy starts fresh, without the share links and older versions of the original.

Press <kbd>?</kbd> to see all the keyboard shortcuts.

## Deleted files

Deleted files wait in **Trash** for 30 days, unless the owner changed that. Press **Restore** to put one back where it was. If its folder is gone too, it goes to **Files**, or to **Locked** if it came from there.

They count toward your storage until they're gone. **Empty trash** deletes them all right away.

## Older versions

![The Versions list in a file's details](./images/versions-light.png)
![The Versions list in a file's details](./images/versions-dark.png)

When you replace or edit a file, the old one stays for 30 days. To get it back, right-click the file, choose **Details** and look under **Versions**. The one you have now becomes a version too, so you can always switch back.

A file keeps its 100 newest versions. They count toward your storage as well, and **Settings**, **Storage** can delete them all at once.

## Clean up space

Go to **Settings**, **Storage** and press **Open** next to **Clean up space**. It shows your biggest files and the ones you have more than once.

**Trash extra copies** keeps one of each. It picks the one you use, meaning one that's shared, a favorite, or has older versions. If it can't tell, it leaves those for you. **Go one by one** lets you look at each file first.

## Locked

Things in **Locked** are behind a PIN and don't show up in search, Recent, share links or the desktop app. You choose the PIN the first time you open it. To put something in, drag it onto **Locked** in the sidebar.

:::caution[Locked doesn't encrypt anything]
Whoever runs the server can still open these files on its disk. If another app reads your `library` folder, such as a media server, tell it to skip `.staaash-locked`, or it will show them too.
:::

It closes after 15 minutes without a click or a key press. If you forgot the PIN, press **Forgot PIN?** and use your account password.

Moving something in deletes its share links. If a desktop app syncs it, the copy on that computer goes to the computer's trash.

You can hide **Locked** from the sidebar in **Settings**, **Appearance**, and open it from **Settings**, **Locked** instead.

## On your phone

Put Staaash on your home screen and it opens full screen, like an app. Your drive needs an `https://` address for this.

- **Android:** open it in Chrome, tap **⋮**, **Add to Home screen**, **Install**.
- **iPhone and iPad:** open it in Safari, tap **Share**, **Add to Home Screen**.

On Android you can then share photos from any app straight to Staaash. Keep it open until the upload is done. Apple doesn't let web apps do that, so on an iPhone, open Staaash and tap **+**.
