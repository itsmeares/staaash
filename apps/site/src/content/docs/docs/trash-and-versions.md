---
title: Trash and Older Versions
description: Get deleted files back, and go back to an earlier save of a file.
---

You can get back a file you deleted, and the old content of a file you changed. Staaash keeps both for 30 days unless your owner changed it.

## Trash

**Move to trash** does not delete a file. It waits in **Trash**, which shows how many days are left before it goes for good.

- Click **Restore** to put an item back where it was.
- Open the **⋯** menu on a file and click **Delete forever** to remove it now.
- **Empty trash** removes everything in the trash, folders too. It is on the Trash page and in **Settings → Storage**.

## Older versions

![The Versions list in a file's details](./images/versions-light.png)
![The Versions list in a file's details](./images/versions-dark.png)

When you upload a file whose name is already taken, Staaash asks whether to **Replace** it or **Keep both**. Keep both saves the upload with a number added, like `notes (1).txt`. When several names clash, you can also **Skip** a file, or turn on the switch to give the same answer for the rest. A folder asks once for all its files with a taken name. <mark>Coming in v2.3.0</mark>

When you replace or edit a file, or the desktop app, a script or an AI app does, Staaash keeps the old content as an older version. Uploading the exact same content again makes no new version. Open a file's details with the **i** button or the **i** key, and look under **Versions**.

- **Restore** makes that version the file's content again. The content it replaces becomes a version too, so nothing is lost.
- The **⋯** menu next to a version can **Download** it or **Delete** it for good.
- The [office editor](/docs/open-and-edit/#edit-office-files) keeps the content from before your first edit in it. That version is marked **Kept** and stays until you delete it, however old it gets. <mark>Coming in v2.3.0</mark>

Each version stays 30 days after it is replaced, unless your owner changed that. A file keeps at most its 100 newest versions, so a file saved very often loses its oldest versions sooner. Versions count toward your storage until they go. **Settings → Storage** shows how much they use and can delete them all at once. Moving a file to the trash keeps its versions, and deleting it for good deletes them too.

A version marked **Damaged** lost its content on disk, so it can only be deleted.
