---
title: Office files, nightly backups and passkeys
description: Edit office files in your browser, get your whole drive copied to a second disk every night, and sign in with your fingerprint.
date: 2026-12-28
banner: ./images/banner.webp
fixes:
  - version: 2.3.1
    date: 2026-12-31
    text: Fixes two ways a share link could show files you didn't share, repairs damaged files from your backup, and makes big folders much faster to move and delete.
    security: true
---

Welcome to Staaash 2.3! You can now open a spreadsheet on your drive and just start typing. Plug in a second disk, and Staaash copies everything to it while you sleep. And if you're tired of typing your password, use your fingerprint instead.

<aside>

## Before you update

- [Copy your database and files by hand](/docs/copy-by-hand/) first, because 2.2 doesn't have the Backups page yet. This release changes the database, so going back to 2.2 means putting that copy back.
- Replace your `docker-compose.yml` with the one from this release. If you changed yours, move your changes to `compose.override.yml`, which updates never touch.
- This release fixes security issues, so update soon.

[How to update](/docs/updating/)

</aside>

## Edit office files

Word, Excel and PowerPoint files open in an editor in your browser and save by themselves. You can start new ones there too. The version from before you started is kept, so you can always go back.

You can also fill in PDF forms now. [See which files you can edit](/docs/open-and-edit/#office-files).

![A household budget spreadsheet with a chart, open for editing in the browser](./images/office.webp)

## Backups to another drive

Plug in a second disk and Staaash [copies your whole drive to it](/docs/backup-and-restore/) every night. It keeps the last 7 backups, and after the first one, only new and changed files take up space.

If your disk dies, install Staaash again and pick a backup on the welcome page.

![The Backups page, with two backup drives and the days you can go back to](./images/backups.webp)

## Passkeys and two-step sign-in

Sign in with [your fingerprint, your face or your device's PIN](/docs/signing-in/). If you'd rather keep your password, you can add a 6-digit code from an app on your phone.

![Settings, with cards for the password, two-step sign-in and passkeys](./images/passkeys.webp)

## Clean up space

See your biggest files and the ones you have more than once. Staaash can [trash the extra copies](/docs/using-the-drive/#clean-up-space) for you and keep the one you use.

![The Clean up space page, with 38.4 GB of duplicates to review](./images/clean-up.webp)

## Links that show and collect

A link can now let people [look through a folder and add their own files](/docs/sharing-files/#folders). One folder can have several links, like one for family to look at and one for the builders to add photos. A QR code opens a link on a phone.

![The share window of a folder with two links, one to view and one to view and upload](./images/links.webp)

## On your phone's home screen

[Add Staaash to your home screen](/docs/using-the-drive/#on-your-phone) and it opens like an app. On Android, you can share photos to it from any other app.

![Staaash on two phones, showing Home and a folder of photos](./images/phone.webp)

## A new video and music player

Your music keeps playing in the corner while you look around. If your browser can't play a video, such as an iPhone's MOV or HEVC, Staaash [makes a copy that it can play](/docs/open-and-edit/#videos-and-music). That works on share links too.

![A video of a beach at sunset in the new player](./images/player.webp)

## Smaller things

- Copy files and folders from the menu, or with Ctrl+C and Ctrl+V.
- Files you add on another device show up without a reload.
- If your connection drops during an upload, it waits and then continues.
- The desktop app updates itself on Windows and with the Linux AppImage.
- If the disk with your files goes missing, Staaash closes instead of saving to the wrong place.
- The server uses less memory when it's idle, and pages open with far less to download.
