---
title: Is Staaash right for you?
description: When Staaash fits, and when Nextcloud, Immich, Syncthing or a network share fits better.
---

Staaash works well if you want your own files in a browser, on a laptop or a phone, and you sometimes send a folder to someone who has no account. It's made for one person, a family or a small group. Everyone gets a private space.

Your files stay normal files in normal folders on your disk, so you can leave whenever you like.

Coming from Google Drive, or choosing between Staaash, Nextcloud and OpenCloud? [See them side by side](/compare/).

## When to pick something else

| You want                                           | Use                         | Because                                                            |
| -------------------------------------------------- | --------------------------- | ------------------------------------------------------------------ |
| Calendars, contacts, chat, two people in one file  | Nextcloud                   | Staaash only does files.                                           |
| Phone photos that back up by themselves            | Immich                      | Staaash has no phone app yet. You upload from the phone's browser. |
| The same folder on two computers, without a server | Syncthing                   | Staaash always needs a server in the middle.                       |
| A drive letter on every computer in the house      | A network share (SMB)       | Staaash can't be mounted as a disk.                                |
| Shared team folders with rights per person         | Nextcloud or a paid service | In Staaash you share by link.                                      |

You can run it next to any of these. Immich for the photos and Staaash for everything else is a good pair.

Just don't let another program change files inside Staaash's `library` folder. Staaash keeps track of every file in there, and a change it didn't make can lose one. Reading is fine.

## Try it first

The [demo](https://demo.staaash.org/) runs in your browser with sample files, and nothing you upload there leaves your computer.

The real thing takes a few minutes to [install](/docs/installation/). If you don't like it, run `docker compose down` and delete its folder.
