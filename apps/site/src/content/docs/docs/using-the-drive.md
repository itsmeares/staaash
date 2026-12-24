---
title: Using the Drive
description: Add files, sort them into folders, and find them again.
---

This page covers the everyday things: adding files, sorting them and finding them.

![The Files page in grid view](./images/drive-files-light.png)
![The Files page in grid view](./images/drive-files-dark.png)

The sidebar has **Home**, **Files**, **Recent**, **Favorites**, **Shared**, **Locked** and **Trash**. The bar at the bottom shows how much space you use.

## Add files

- Click **New**, then **Upload files** or **Upload folder**.
- Or drag files and folders from your computer onto the page.
- Or copy files on your computer and press <kbd>Ctrl</kbd> <kbd>V</kbd> (<kbd>⌘</kbd> <kbd>V</kbd> on a Mac) in a folder.

Uploads show their progress while they run. Staaash checks every file after it arrives, so a broken upload never shows up as a file.

To make a folder, click **New**, then **New folder**. **New text file** and **New Markdown file** make an empty file and open it for editing. **New document**, **New spreadsheet** and **New presentation** make a blank Word, Excel or PowerPoint file and open it in the [office editor](/docs/open-and-edit/#edit-office-files). <mark>Coming in v2.3.0</mark>

## On your phone

<mark>Coming in v2.3.0</mark>

Put Staaash on your home screen, and it opens full screen like an app. You need a drive address that starts with `https://`. See [Remote Access](/docs/remote-access/).

- **Android:** open your drive in Chrome, tap **⋮**, then **Add to Home screen**, then **Install**.
- **iPhone and iPad:** open your drive in Safari, tap **Share**, then **Add to Home Screen**.

On Android you can then upload from any app. Select photos or files, tap **Share**, pick **Staaash** and choose a folder. Keep Staaash open until the upload is done. If it closes early, it asks again the next time you open it.

iPhones and iPads don't let web apps into their Share menu. There, open Staaash and tap **+**, then **Upload files**.

## Work with files and folders

Click the **⋯** button on an item, or right-click it, to see what you can do:

- **Open**, **Download**, **Rename**, **Move…** and **Move to trash**.
- **Copy** and **Copy to…**. A copy keeps the name, and a copied file keeps its content and modified date. It does not keep older versions, share links, favorites or folder colors. If the name is taken, the copy gets a number, like `notes (1).txt`. <mark>Coming in v2.3.0</mark>
- **Edit** for a text file. See [Edit text files](/docs/open-and-edit/#edit-text-files).
- **Download as zip** for a folder.
- **Color** to give a folder a color.
- **Add to favorites**.
- **Share** to make a link. See [Sharing Files](/docs/sharing-files/).
- **Details** to see the size, dates and where it lives.

You can also drag items onto a folder to move them, or press <kbd>Ctrl</kbd> <kbd>X</kbd> or <kbd>Ctrl</kbd> <kbd>C</kbd>, open another folder, and press <kbd>Ctrl</kbd> <kbd>V</kbd> to move or copy them there. Select several items with <kbd>Ctrl</kbd> or <kbd>Shift</kbd> and a click, or drag across empty space. Press <kbd>?</kbd> to see every keyboard shortcut.

## Find things

![Search results for the word paint](./images/search-light.png)
![Search results for the word paint](./images/search-dark.png)

- Press <kbd>/</kbd> or click the search box at the top. Search ignores capitals and accents, so `cafe` finds `Café`.
- **Recent** shows your latest files and activity.
- **Favorites** lists what you marked. Click **Pin** on a favorite to keep it in the sidebar.
- The list and grid buttons at the top of a page switch the view. **Type** shows only one kind of file, like photos or PDFs.

### Words inside files

Search also finds words inside your files: text files, PDFs, Word, Excel and PowerPoint files, OpenDocument files, EPUB books and saved web pages. It reads the first 1 MB of each file's text, which is about a million letters in English and fewer in Greek, Russian or Chinese. Words after that aren't found. Name matches come first. A match inside a file shows the words around it when it is in the first 100,000 characters; further in, the file is still found, with the start of its text.

Every word you type must be in the file, at the start of a word. `inv 2024` finds a PDF that says "Invoice no. 2024-17". One-letter words outside quotes are left out. Put words in quotes, like `"due friday"`, to find them in that order. Quoted words must match whole words, and in a long file they are only found in about the first 16,000 words.

New uploads are usually searchable within a minute. When the server is busy reading other files, it takes longer. Scanned PDFs and photos of paper take longer, because each page is read one by one. Your drive's owner decides whether scans are read at all. Servers installed on Windows don't read scans.

## Get things back

A file you move to the trash waits there for 30 days, unless your owner changed that. See [Trash and Older Versions](/docs/trash-and-versions/).

### Older versions

When you replace or edit a file, Staaash keeps the old content. See [Older versions](/docs/trash-and-versions/#older-versions).

## Clean up space

<mark>Coming in v2.3.0</mark>

Open **Settings**, then **Storage**, and click **Open** next to **Clean up space**. It shows what takes space: extra copies of the same file, your biggest files, the trash and older versions.

**Duplicates** lists files that are in your drive more than once. Only exact copies count, also when their names differ. Files in [Locked](/docs/locked/) are never listed.

- **Trash extra copies** keeps one copy of each file. The copy you use stays: one that is shared, a favorite, pinned or has older versions. If you use more than one, the file is left for you to choose. If you use none, a copy named like `photo (1).jpg` goes first, then the newer ones.
- **Go one by one** opens each file, so you can look at its copies. **Keep** keeps that copy and trashes the others. **Keep all** trashes nothing, and the file leaves the list until a new copy appears.

Files you remove from **Duplicates** and **Biggest files** go to the trash first. Older versions are deleted for good.

## Locked

Keep private files behind a PIN. See [Locked](/docs/locked/).
