---
title: A desktop app and a new design
description: Keep folders on your computer and your drive the same, enjoy a new look on every screen, and run Staaash on Windows without Docker.
date: 2026-11-20
banner: ./images/banner.webp
---

Welcome to Staaash 2.0! This is a big one. There's now a desktop app that keeps a folder on your computer and on your drive the same, all by itself. Every screen has a new look, on your computer and on your phone. And if Docker isn't your thing, you can run Staaash on Windows with one installer.

<aside>

## Before you update

- Back up your database and files together first. This release changes the database and removes parts of the old one, so going back to 1.x means restoring that backup.
- Replace your `docker-compose.yml` with the one from this release, keep your own `.env`, and set `STAAASH_VERSION` in it.

[How to update](/docs/updating/)

</aside>

## Desktop app

[Keep folders on your computer and your drive the same](/docs/desktop-app/), on Windows, macOS and Linux. If a file changed on both sides, both versions are kept. Deleted files go to the trash.

![The desktop app syncing 23 files, with progress for each upload](./images/desktop.webp)

## New design

Every screen is redone, in light and dark, on desktop and phone.

![A folder of renovation photos in the new design](./images/folder.webp)

## Photo galleries

A shared folder of photos opens as a gallery.

![A shared folder of photos as a visitor sees it](./images/share.webp)

## Windows server

Run Staaash on Windows without Docker. [One installer](/docs/windows-server/) sets up everything.

## Your own domain

Open your drive at your own address over HTTPS, with [a certificate that Staaash's Caddy setup gets](/docs/reverse-proxy/) for you.
