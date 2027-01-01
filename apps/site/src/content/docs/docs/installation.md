---
title: Install Staaash
description: Set up Staaash with Docker Compose and create the owner account.
---

## Requirements

- A 64-bit Linux, Mac or Windows computer, Intel/AMD or ARM
- Docker with Compose, or Docker Desktop on Mac and Windows
- At least 1 GB of free memory
- 2 CPU cores, if you want to [search scanned papers](/docs/configuration/#reading-scans)

If `docker compose version` prints a number, Docker is ready.

On Windows there is also [an installer that doesn't need Docker](/docs/windows-server/).

## 1. Download two files

```console
mkdir staaash && cd staaash
curl -LO https://github.com/itsmeares/staaash/releases/latest/download/docker-compose.yml
curl -L -o .env https://github.com/itsmeares/staaash/releases/latest/download/example.env
```

Without a terminal, download [`docker-compose.yml`](https://github.com/itsmeares/staaash/releases/latest/download/docker-compose.yml) and [`example.env`](https://github.com/itsmeares/staaash/releases/latest/download/example.env) into a new folder, and rename `example.env` to `.env`.

## 2. Choose a database password

Open `.env` and change `DB_PASSWORD`. You'll never type it, so make it long. `openssl rand -hex 24` prints a good one.

Pick it now, because the database keeps the password it was first started with.

If your files should go on another disk, set `UPLOAD_LOCATION` to a folder there too. Everything else can stay as it is.

## 3. Start it

:::caution[Is this server open to the internet?]
The first person to open Staaash becomes its owner. On a rented server or a shared network, set `STAAASH_PORT=127.0.0.1:2113` in `.env` before you start, so nobody gets there before you.

Then run `ssh -L 2113:localhost:2113 you@your-server` on your own computer, and open `http://localhost:2113` there.
:::

```console
docker compose up -d
```

The first start downloads a lot and can take a few minutes.

## 4. Create your account

Open `http://localhost:2113`. From another computer, use the server's address, such as `http://192.168.1.20:2113`.

The account you make here is the **owner**. It can invite people and change the settings, and nobody can delete it.

Your files go into the `library` folder and the database into `postgres`, both next to `docker-compose.yml`. Don't change anything in them by hand, or Staaash can lose track of a file.

## What next

Set up [backups](/docs/backup-and-restore/) before you put anything important in. After that, most people want to [reach it from outside](/docs/remote-access/) or [invite someone](/docs/user-management/).

If the page doesn't open, start with [Troubleshooting](/docs/troubleshooting/).
