---
title: Storage check
description: What to do when a file says "Needs a storage check".
---

Before Staaash moves, renames or deletes a file, it writes down what it's going to do. If the power goes out in the middle, it reads that note and finishes the job.

Sometimes it can't tell what happened. Then it stops that one change, keeps every file and asks the owner. The rest of the drive keeps working.

If you're not the owner, click **Needs a storage check** on the file and send them the reference number.

## What the owner does

![Storage changes with four items under Needs review](./images/storage-changes-light.png)
![Storage changes with four items under Needs review](./images/storage-changes-dark.png)

Open **Admin**, **Maintenance**, **Storage changes**.

A yellow badge means it's still trying, and something is in its way, such as a full disk. Fix that, then wait a minute or press **Retry now**.

A red **Needs review** badge means you have to choose. Press **Review** to see what Staaash found on the disk. It only offers what's possible:

- **Finish** goes ahead with the change. Anything left in the old place becomes a copy.
- **Keep** accepts the files as they are on the disk now.
- **Undo** puts things back as they were.
- **Remove** takes the item out of the drive, if it isn't in either place anymore.

Copies get a name like `Photos (recovered, 2026-11-25 14-09)` and a notice tells the person about them.

:::danger[Don't move files on the disk yourself]
Your files are safe as long as this waits. Changing the folder by hand can lose one. Only do it if the page says **Fix it on the server** and tells you how.
:::

## If you're stuck

Leave everything as it is. Press **Copy** on the review page, then look for the operation ID in the log:

```console
docker compose logs worker | grep <operation ID>
```

[Open an issue](https://github.com/itsmeares/staaash/issues/new/choose) with both. Take out file names you want to keep private.
