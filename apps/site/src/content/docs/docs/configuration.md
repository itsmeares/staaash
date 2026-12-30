---
title: Settings
description: Every setting in the .env file, and the admin settings that need explaining.
---

Settings live in two places. The `.env` file next to `docker-compose.yml` has the ones Staaash needs when it starts. Everything else is in the app, under **Admin**, **Settings**, where only the owner can change things.

After you edit `.env`, apply it with `docker compose up -d`. A plain `restart` doesn't read the file again.

Don't change `docker-compose.yml` itself. The next update replaces it.

## Files and database

### `UPLOAD_LOCATION`

The folder that holds everyone's files. Default: `./library`.

To move it later, run `docker compose down`, move the folder, change this line and start again.

<mark>Coming in v2.3.1</mark> A hard drive with your files can go to sleep when nobody uses Staaash. Keep the database on another drive for that, because Staaash saves to it every 30 seconds.

### `DB_DATA_LOCATION`

The folder that holds the database. Default: `./postgres`. It has to be on a local disk, and it belongs to the files folder. Never swap one without the other.

### `DB_PASSWORD`

The database password. Set it before the first start and leave it alone after that, because the database keeps the first one. If it has a `$`, a `#` or a space, put it in single quotes.

## Address

### `STAAASH_PORT`

The port Staaash uses. Default: `2113`.

```dotenv
STAAASH_PORT=8080
```

With `127.0.0.1:2113`, only the server itself can open it. Use that behind a reverse proxy.

### `STAAASH_PUBLIC_URL`

The address people use from outside, such as `https://drive.example.com`. Share links start with it. Without it, a link gets the address you had open when you made it.

### `COMPOSE_FILE`

Turns on [HTTPS with the release files](/docs/reverse-proxy/#https-with-the-release-files), together with `COMPOSE_PATH_SEPARATOR`.

## Running Staaash

### `STAAASH_VERSION`

The version to run. You change this when you [update](/docs/updating/).

### Run as your own user

Staaash runs as root unless you set `STAAASH_USER`, so root owns the files in `library`. Running it as yourself helps if you also read them over a network share.

1. Run `id`. If it says `uid=1000(you) gid=1000(you)`, your numbers are `1000:1000`.
2. Stop Staaash and give yourself the files folder:

   ```console
   docker compose down
   mkdir -p ./library
   sudo chown -R 1000:1000 ./library
   ```

   If you changed `UPLOAD_LOCATION`, use that folder. Don't do this to `postgres`. The database has its own user.

3. Add `STAAASH_USER=1000:1000` to `.env`.
4. Run `docker compose up -d`, then `docker compose exec staaash id`. It should show your numbers.

If it still says `uid=0(root)`, your `docker-compose.yml` is older than v2.2.0. Get the one from the newest release and start again.

If Staaash says it can't write to the files folder, step 2 is missing. Admin **Overview** shows the exact command to run.

### `OIDC_*`

These turn on [single sign-on](/docs/single-sign-on/).

### Settings you probably don't need

- `SECURE_COOKIES`: Staaash works this out from the address.
- `UPLOAD_STAGING_RETENTION_HOURS`: how long half-finished uploads stay. It overrules the setting in the app.
- `DB_USERNAME` and `DB_DATABASE_NAME`: leave them as they are.

## Settings in the app

Each one is explained on the screen. These are worth knowing about first:

- **Trash** and **Versions** keep things for 30 days. If you lower Trash, the next cleanup deletes everything older than the new number.
- **Media previews** can make smaller copies of videos so they play smoothly. That uses a lot of processor time on a small server.
- **Uploads** sets the largest file people can send.

## Reading scans

Staaash reads the text in documents for [search](/docs/search/). Scanned papers are pictures, so it has to work out the letters first, and that takes 3 to 7 seconds a page on one core.

**Automatic** reads scanned PDFs if the server has two or more cores. On a server with only one core, everything else got up to twice as slow in our tests while scans were being read, so there it stays off.

You can change this under **Search**. Pick only the languages your papers are in, because each one makes every page slower. **PDFs and pictures** goes through every photo in every drive, which can take days.
