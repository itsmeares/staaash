---
title: Search inside files, single sign-on and API keys
description: Find a file by the words inside it, sign in with the login you already use, and let AI apps and scripts work with your drive.
date: 2026-11-29
banner: ./images/banner.webp
---

Welcome to Staaash 2.1! Can't remember what you called that file? Type a word from inside it and Staaash finds it, even on a scanned page. If you already have one login for everything you host, it works here too. And you can let an AI app or a script into your drive, but only as far as you want.

<aside>

## Before you update

- Back up your database and files together first. This release changes the database, so going back to 2.0 means restoring that backup.
- Replace your `docker-compose.yml` with the one from this release, then run `docker compose up -d --remove-orphans`. The separate `migrate` service is gone.
- The worker reads your existing files for search, which takes a while on a big library. Admins can turn scans off in **Settings**, **Search**.

[How to update](/docs/updating/)

</aside>

## Search inside files

[Find a file by the words in it](/docs/search/#words-inside-files). That works for PDFs, Office files, EPUB books and text files, and even for scanned paper.

![Searching the drive for the word tax](./images/search.webp)

## API keys and MCP

Let [AI apps and scripts](/docs/api-keys/) use your drive. A key can be read-only or kept to one folder, and you can take it back whenever you want.

![The window for a new key, with who uses it, what it can do and when it ends](./images/api-key.webp)

## Single sign-on

Sign in with Pocket ID, Authentik, Authelia, Keycloak or [another OIDC provider](/docs/single-sign-on/) you already run.

## Storage check

If a crash leaves a file change unclear, Staaash keeps every file and the owner [chooses what to do](/docs/storage-check/).

## Smaller things

- The new admin pages show what needs attention, and can run failed jobs again.
- In the desktop app, you can stop syncing one file, see what is waiting, and choose the theme.
- Big folder moves work on slow servers such as a Raspberry Pi.
- Browser uploads just under 100 MB no longer fail behind Cloudflare Tunnel.
