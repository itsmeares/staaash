---
title: Locked folder, file versions and text editing
description: Keep private files behind a PIN, get the old version back when you save over a file, and edit text without downloading it.
date: 2026-12-15
banner: ./images/banner.webp
fixes:
  - version: 2.2.3
    date: 2026-12-20
    text: Stops the worker from writing large amounts of data to the disk every minute.
  - version: 2.2.2
    date: 2026-12-16
    text: Fixes a security issue with the return link after sign-in, and a desktop warning about removed folders.
    security: true
---

Welcome to Staaash 2.2! We've all saved over the wrong file at some point. Now the old version stays around for 30 days, so you can just get it back. There's also a place behind a PIN for your private files, and you can fix a typo in a text file without downloading it first.

<aside>

## Before you update

- Back up your database and files together first. This release changes the database, so going back to 2.1 means restoring that backup.
- Replace your `docker-compose.yml` with the one from this release.
- Update the desktop app to 2.2 too. An older one stops syncing with a 2.2 server.
- Before you set the new `STAAASH_USER`, follow [Run as your own user](/docs/configuration/#run-as-your-own-user), or uploads fail.
- Other sites can no longer show Staaash inside a frame, so a dashboard that did needs a link instead.

[How to update](/docs/updating/)

</aside>

## Edit text files

[Open a text, Markdown, CSV or config file](/docs/open-and-edit/#text-files), press **Edit**, and save. If the file changed somewhere else while you were typing, you see both versions and choose.

![A Markdown file open in the text editor, with the preview beside it](./images/text-editor.webp)

## Older versions

When you replace or edit a file, the old one stays for 30 days. Save over something by mistake and you can still [get it back](/docs/using-the-drive/#older-versions).

![The Versions list in a file's details](./images/versions.webp)

## Locked

Private files sit [behind a PIN](/docs/using-the-drive/#locked), and stay out of search, Recent, share links and the desktop app. It isn't encryption, so whoever runs the server can still open them on its disk.

## Upload-only links

Let people [send you files without an account](/docs/sharing-files/#collect-files), and without seeing what others sent.

## Open on this computer

[Open a drive file](/docs/desktop-app/#open-files-from-the-drive) in Word, Photoshop or any program on your computer. Each time you save, the drive gets the new version.

## Photos and 3D prints

[RAW, HEIC and TIFF photos](/docs/open-and-edit/#photos) open without another program. Turn a 3D model around before you print it, or see how long the G-code will take.

## Turn off accounts

The owner can [lock someone out at once](/docs/user-management/), or delete their account and files.
