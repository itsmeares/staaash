---
title: Configuration
description: Every setting in the .env file and the admin Settings screen.
---

Staaash has two places for settings:

- The `.env` file next to your `docker-compose.yml`. It holds things that must be known when Staaash starts, like folders and the database password. After you change it, run `docker compose up -d` to apply it.
- The admin **Settings** screen inside the app. It holds everyday choices, like upload size. Changes apply right away.

## The `.env` file

:::caution[Set `DB_PASSWORD` once]
The database keeps the password it was made with. Changing `DB_PASSWORD` after the first start stops Staaash from connecting.
:::

| Setting                                  | What it does                                                                                                                                                                                      | Default      |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------ |
| `UPLOAD_LOCATION`                        | The folder on your computer that holds your files.                                                                                                                                                | `./library`  |
| `DB_DATA_LOCATION`                       | The folder on your computer that holds the database.                                                                                                                                              | `./postgres` |
| `DB_PASSWORD`                            | The database password. Change it before the first start. To make one: `openssl rand -hex 24`. Put it in single quotes if it has `$`, `#` or a space. Before v2.2.0, use letters and numbers only. | `change-me`  |
| `STAAASH_PORT`                           | The port Staaash opens on your computer. See [Change the port](#change-the-port).                                                                                                                 | `2113`       |
| `STAAASH_PUBLIC_URL`                     | The web address people use, such as `https://drive.example.com`. Share links use it. Leave it unset if you only use Staaash at home.                                                              | not set      |
| `STAAASH_VERSION`                        | Which version of Staaash to run. Release files set this to an exact version.                                                                                                                      | `latest`     |
| `STAAASH_USER`                           | The user and group Staaash runs as, such as `1000:1000`. See [Run as your own user](#run-as-your-own-user).                                                                                       | root         |
| `COMPOSE_FILE`, `COMPOSE_PATH_SEPARATOR` | Turn on HTTPS with the release files. See [Reverse Proxy](/docs/reverse-proxy/).                                                                                                                  | not set      |
| `DB_USERNAME`                            | The database user. Leave it alone.                                                                                                                                                                | `postgres`   |
| `DB_DATABASE_NAME`                       | The database name. Leave it alone.                                                                                                                                                                | `staaash`    |
| `SECURE_COOKIES`                         | `true` or `false`. Usually you do not need it. Staaash already uses secure cookies on HTTPS and normal cookies on plain HTTP.                                                                     | not set      |
| `UPLOAD_STAGING_RETENTION_HOURS`         | How many hours a half-finished upload is kept before cleanup. When set, it wins over the admin setting.                                                                                           | 2 hours      |
| `OIDC_*`                                 | Single sign-on with Pocket ID or another OIDC provider. See [Single Sign-On](/docs/single-sign-on/).                                                                                              | not set      |

`DB_USERNAME`, `DB_DATABASE_NAME`, `SECURE_COOKIES` and `UPLOAD_STAGING_RETENTION_HOURS` are under **Advanced** in `example.env`, with a `#` in front. Remove the `#` only if you need one.

Change the storage folders **before** the first start. If you move them later, stop Staaash, move the folder, update `.env`, and start again. The database folder and the files folder must always stay a matching pair.

Do not edit the `volumes:` lines inside `docker-compose.yml`. Change `UPLOAD_LOCATION` and `DB_DATA_LOCATION` in `.env` instead.

### Change the port

Staaash listens on port `2113`. To use another port, set it in `.env` and run `docker compose up -d`:

```dotenv
STAAASH_PORT=8080
```

Now Staaash is at `http://localhost:8080`. Do not change the port in `docker-compose.yml`. The next update replaces that file, and your change with it.

To keep Staaash reachable only from the same computer, for example behind a proxy, use `STAAASH_PORT=127.0.0.1:2113`.

### Share link address

If people open your drive through a domain name, set `STAAASH_PUBLIC_URL` so share links use that name. Without it, links use whatever address the person created them from. See [Reverse Proxy](/docs/reverse-proxy/).

### Run as your own user

Staaash runs as root by default, so root owns every file in your `library` folder. To own them yourself, for example to read them over a network share, run Staaash as your own user:

1. Find your user and group numbers. Run `id`. The output starts like `uid=1000(you) gid=1000(you)`, so yours are `1000:1000`.
2. Stop Staaash: `docker compose down`.
3. Give that user your files folder and everything in it. The commands use `./library`. Put your `UPLOAD_LOCATION` folder in its place. On a new install, make the folder first, or Docker makes it for root:

   ```console
   mkdir -p "./library"
   sudo chown -R 1000:1000 "./library"
   ```

4. Add the numbers to `.env`:

   ```dotenv
   STAAASH_USER=1000:1000
   ```

5. Start Staaash: `docker compose up -d`. Do not use `docker compose restart` here. It ignores changes in `.env`.
6. Check which user Staaash runs as:

   ```console
   docker compose exec staaash id
   ```

   The numbers should be yours, such as `uid=1000`. The name next to them can be different.

If it says `uid=0(root)`, look at your `docker-compose.yml`. Files from before v2.2.0 have no `user:` lines and ignore `STAAASH_USER`. Replace yours with the one from the [newest release](https://github.com/itsmeares/staaash/releases), as in [Updating](/docs/updating/), then do steps 2 to 6 again.

Leave the `postgres` folder alone. The database runs as its own user, so it is normal that you do not own that folder.

If you skip step 3, Staaash keeps your files and stops writing. The **Files volume** row on the admin Overview and the worker log show the error, which user Staaash runs as, and the `chown` command that fixes the owner. Put your files folder in place of `<your UPLOAD_LOCATION folder>`, run it, then `docker compose restart`.

You can also write the numbers straight into the `user:` lines in `docker-compose.yml`, as other apps do, instead of using `.env`. Both services, `staaash` and `worker`, must have the same numbers. Put them back if you replace the file on an update.

To go back to root, remove `STAAASH_USER` from `.env` and run `docker compose up -d`. If you wrote the numbers into the `user:` lines, set both back to `"${STAAASH_USER:-root}"` first.

## Admin settings inside the app

Only the owner can open these. Go to **Admin**, then **Settings**.

| Section        | What you can change                                                                                                                                                                                                                                                          |
| -------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| General        | The drive name shown in the sidebar, on the sign-in page and on share links.                                                                                                                                                                                                 |
| Uploads        | Largest single file, how long one upload may take, how long unfinished uploads are kept, and the space unfinished uploads may use per person and in total.                                                                                                                   |
| Media previews | Small pictures of photos and videos, smaller video copies for smooth playback, when to make them (on upload, on first play, or when shared), which videos get a copy, and how long unused copies are kept. Video copies use a lot of processing power.                       |
| Versions       | How long an older version of a file is kept after it is replaced, 30 days by default. Versions count toward each person's storage until then.                                                                                                                                |
| Trash          | How long trashed items wait before they are deleted for good, 30 days by default. Lowering it asks first, because the next daily cleanup deletes everything older.                                                                                                           |
| Sessions       | How long people stay signed in. <mark>Coming in v2.3.0</mark> Two-step sign-in for everyone.                                                                                                                                                                                 |
| Downloads      | How long generated zip files are kept.                                                                                                                                                                                                                                       |
| Search         | Whether to read scans: Off, Scanned PDFs, or PDFs and pictures, and which languages to read them in. Automatic reads scanned PDFs on a server with 2 or more CPU cores and nothing on 1 core. The status line shows how many files are read and how many scanned pages wait. |
| Updates        | Whether to check for new versions, and which releases to follow: Automatic, Stable or Release candidates.                                                                                                                                                                    |
| Scheduling     | The drive time zone, and the time of daily maintenance.                                                                                                                                                                                                                      |
| Worker         | When the worker counts as down because it has not reported in.                                                                                                                                                                                                               |

Hover or read the small text under each setting. It says what the setting does. When a section differs from the defaults, a reset button appears to put it back. General has no reset button, because the drive name has no default.

## Reading scans

Text files, PDFs with text, Office files, books and web pages are always read for search. Scans, meaning PDF pages that are pictures of paper and, if you choose, photos and screenshots, need OCR, which costs processing power.

- One page takes 3 to 7 seconds on one CPU core, one page after another.
- On a server with 1 CPU core, opening folders and uploads were 1.4 to 1.9 times slower while scans ran. With 2 or more cores they barely changed.
- Each language you add makes every page slower: English alone took 2.8 seconds a page on one core, five languages 6.7 seconds. Pick the languages your papers are written in.
- **PDFs and pictures** scans every photo in every drive. On a big photo library that takes days.

Files over 100 MB are not read, except plain text. Of a web page, the first 16 MB is read, and of an Office file or book, the first 256 MB once unpacked. Each file keeps at most 1 MiB of text, about 300 pages. Changing the languages reads scanned pages again in the new ones.

## Per-person limits

The owner can give each person a storage limit. See [User Management](/docs/user-management/).
