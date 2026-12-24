---
title: Admin Guide
description: The admin screens for health, users, storage, background jobs and settings.
---

The admin area is where you check that your drive is healthy. Open it from the sidebar. The owner is the account that set up the instance, and only the owner can change things here. A person with **Admin access** can look but not change anything. See [User Management](/docs/user-management/).

Being the owner means you run the box. It does not mean you can read other people's files. Members stay private.

The admin area has these screens: Overview, Users, Jobs, Maintenance, Backups and Settings.

## Overview

![Admin overview](./images/admin-overview-light.png)
![Admin overview](./images/admin-overview-dark.png)

This is your daily check. It shows:

- **Needs attention.** Anything to act on, such as a storage change to review, jobs that gave up, or someone close to their storage limit.
- **Counts.** People, files, folders and open share links.
- **Space.** How full the disk is, and how much each person uses.
- **Health.** Is the database reachable? Is the files folder writable? Is the worker running? Does the disk have space? Do the files on disk match what the database remembers (the restore check)? Do open pages get live updates through your proxy? The last line is the version you run. Press **Check now** to look for a new one.

If a health line shows a problem, read [Troubleshooting](/docs/troubleshooting/).

## Users

![Users](./images/admin-users-light.png)
![Users](./images/admin-users-dark.png)

The list of people, their role, and how much storage each person uses. Press **Invite** to add someone. Press a person to change their name, email, role or storage limit, or to reset their password. See [User Management](/docs/user-management/) for each step.

## Jobs

![Jobs](./images/admin-jobs-light.png)
![Jobs](./images/admin-jobs-dark.png)

Jobs are tasks the worker does in the background. Each row says when the job last ran or runs next. If no worker is online, a warning shows at the top, and previews and cleanup stop until the worker is back.

| Job                     | What it does                                                                                      | Run by hand?   |
| ----------------------- | ------------------------------------------------------------------------------------------------- | -------------- |
| Clean temporary uploads | Removes leftovers of unfinished uploads.                                                          | Yes            |
| Empty trash             | Permanently deletes files that stayed in trash too long.                                          | Yes            |
| Remove old versions     | Deletes older versions of files once they pass the keep window.                                   | Yes            |
| Check for updates       | Looks for a new Staaash release.                                                                  | Yes            |
| Restore check           | Compares files on disk with the database. Run it after a restore.                                 | Yes            |
| Create preview files    | Makes video preview files.                                                                        | Automatic only |
| Clean preview files     | Removes old preview files.                                                                        | Automatic only |
| Clean zip files         | Removes old zip files.                                                                            | Automatic only |
| Back up to other drives | Copies files and the database to the drives in **Backups**. <mark>Coming in v2.3.0</mark>         | In **Backups** |
| Read words in files     | Reads the text inside files for search, and scans if Search settings allow it and the server can. | Automatic only |

Press **Details** to see a job's latest runs. Press a run to see each step it took. When runs fail, the row shows how many. Press that count to open the failed runs and **Retry** or **Dismiss** each one, or all at once. A failed preview names whose file it was, not the file, and it never stops the file itself from working.

Staaash deletes successful runs after 7 days, and cancelled or dismissed runs after 30 days. Failed runs stay until you retry or dismiss them, and the latest run of each job always stays.

## Maintenance

One line per check, each with one button.

- **Storage changes.** A file move, rename or delete is written down before it happens, so a crash cannot lose a file. If one stopped halfway, press **Review** to choose what to keep. See [Storage Check](/docs/storage-check/).
- **Restore check.** Compares files on disk with the database. Press **Run** after a restore.

## Backups

<mark>Coming in v2.3.0</mark> Copies everything to other drives on a schedule. Each drive shows its backups, how much space they take, and what went wrong if one failed. Turn a drive on to use it, pick the days and time, and choose how many old backups to keep. Press **Back up now** to start one at once. How to connect a drive is in [Backup and Restore](/docs/backup-and-restore/).

## Settings

![Settings](./images/admin-settings-light.png)
![Settings](./images/admin-settings-dark.png)

Upload limits, previews, sign-in time, update checks and more. Every setting is explained in [Configuration](/docs/configuration/).
