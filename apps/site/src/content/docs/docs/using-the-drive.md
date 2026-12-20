---
title: Using the Drive
description: Upload, organize, find and preview files, lock private ones, and get them back from the trash.
---

This page covers the everyday things: adding files, finding them, and getting them back.

![The Files page in grid view](./images/drive-files-light.png)
![The Files page in grid view](./images/drive-files-dark.png)

The sidebar has **Home**, **Files**, **Recent**, **Favorites**, **Shared** and **Trash**. The bar at the bottom shows how much space you use.

## Add files

- Click **New**, then **Upload files** or **Upload folder**.
- Or drag files and folders from your computer onto the page.
- Or copy files on your computer and press `Ctrl+V` (`⌘V` on a Mac) in a folder.

Uploads show their progress while they run. Staaash checks every file after it arrives, so a broken upload never shows up as a file.

To make a folder, click **New**, then **New folder**. **New text file** and **New Markdown file** make an empty file and open it for editing. **New document**, **New spreadsheet** and **New presentation** make a blank Word, Excel or PowerPoint file and open it in the [office editor](#edit-office-files). Coming in v2.3.0.

## Work with files and folders

Click the **⋯** button on an item, or right-click it, to see what you can do:

- **Open**, **Download**, **Rename**, **Move…** and **Move to trash**.
- **Copy** and **Copy to…**. A copy keeps the name, and a copied file keeps its content and modified date. It does not keep older versions, share links, favorites or folder colors. If the name is taken, the copy gets a number, like `notes (1).txt`. Coming in v2.3.0.
- **Edit** for a text file. See [Edit text files](#edit-text-files).
- **Download as zip** for a folder.
- **Color** to give a folder a color.
- **Add to favorites**.
- **Share** to make a link. See [Sharing Files](/docs/sharing-files/).
- **Details** to see the size, dates and where it lives.

You can also drag items onto a folder to move them, or press `Ctrl+X` or `Ctrl+C`, open another folder, and press `Ctrl+V` to move or copy them there. Select several items with `Ctrl` or `Shift` and a click, or drag across empty space. Press `?` to see every keyboard shortcut.

## Find things

- Press `/` or click the search box at the top. Search ignores capitals and accents, so `cafe` finds `Café`.
- **Recent** shows your latest files and activity.
- **Favorites** lists what you marked. Click **Pin** on a favorite to keep it in the sidebar.
- The list and grid buttons at the top of a page switch the view. **Type** shows only one kind of file, like photos or PDFs.

### Words inside files

Search also finds words inside your files: text files, PDFs, Word, Excel and PowerPoint files, OpenDocument files, EPUB books and saved web pages. It reads the first 1 MB of each file's text, which is about a million letters in English and fewer in Greek, Russian or Chinese. Words after that aren't found. Name matches come first. A match inside a file shows the words around it when it is in the first 100,000 characters; further in, the file is still found, with the start of its text.

Every word you type must be in the file, at the start of a word. `inv 2024` finds a PDF that says "Invoice no. 2024-17". One-letter words outside quotes are left out. Put words in quotes, like `"due friday"`, to find them in that order. Quoted words must match whole words, and in a long file they are only found in about the first 16,000 words.

New uploads are usually searchable within a minute. When the server is busy reading other files, it takes longer. Scanned PDFs and photos of paper take longer, because each page is read one by one. Your drive's owner decides whether scans are read at all. Servers installed on Windows don't read scans.

## Look at files

Click a file to open it. Photos, videos, music, PDFs, text files and 3D print files open right in the browser. Word, Excel, PowerPoint and OpenDocument files open in the [office editor](#edit-office-files), coming in v2.3.0. Use the arrow keys to go to the next file in the folder.

### 3D print files

STL, 3MF, OBJ and GLB files open in a 3D view. Drag to turn the model, and scroll or pinch to zoom. **Reset view** brings it back. STL and 3MF files show their size in millimetres on a grid of 10 mm squares. OBJ and GLB files don't say which unit they use, so they show no size. 3MF files show the filament colors saved in them, and a project with several build plates shows plate 1 first, with buttons for the others. On a phone, swipe in from the side of the screen to go to the next file, since a drag turns the model.

G-code opens on the picture the slicer saved in it, with the print time, filament, layer height, printer and material when the file names them. **Show G-code** shows the raw lines.

Lists show a picture of each 3D file and G-code file, the same way they show photo thumbnails. Staaash uses the picture the slicer saved, or draws the model when there is none. Models larger than 256 MB or with more than 5 million triangles are not shown, and compressed GLB files can't be read. Download those to open them in another app.

Camera RAW photos (such as NEF, ARW, CR3, RAF and DNG), HEIC and TIFF photos open too. The server makes a JPEG of each one to show, which takes a few seconds after upload; until then the viewer says **Preparing preview**. **Download** always gives you the original file. A camera that came out after the server's RAW reader was last updated shows only **Download** until an update adds it.

With the [desktop app](/docs/desktop-app/#open-files-from-the-drive), **Open on this computer** opens a file in a program on your computer and syncs your changes back to the drive.

### Edit text files

Text, Markdown and CSV files up to 16 MB can be edited in the browser. Open the file and click **Edit**, or choose **Edit** from the **⋯** menu. Click **Save** or press `Ctrl+S` (`⌘S` on a Mac). Each save keeps the old content as an [older version](#older-versions).

- A CSV file up to 4 MB opens as a table. **Source** shows its text.
- While you edit a Markdown or CSV file, **Split** shows the text and the result side by side, and **Preview** shows only the result. Phones have **Edit** and **Preview**.
- Save before you close the tab. The browser asks first, and it also tries to keep unsaved changes: click **Edit** on the file again, then **Restore**. If the file changed since, click **Compare** instead. Typing since your last pause of a second may be missing, and nothing is kept when browser storage is full or turned off, or for files in Locked.
- If the file changed somewhere else while you were editing, both versions show side by side. Take what you need from the saved version, then click **Save mine**. The arrow next to a change copies that part of the saved version into yours. On a phone they show in one column, with **Keep mine** and **Use saved** on each change. **Keep both** saves your text as a new file next to the saved one, and **Use saved version** drops your text.
- If the file was deleted while you were editing, your text stays on screen. **Save as a copy** saves it as a new file, at the top of **Files** if its folder is gone too.
- A file that isn't UTF-8 text, or that mixes Windows and Unix line breaks, can only be read. Saving it could change parts you never touched.

### Edit office files

Coming in v2.3.0.

Word (`.docx`), Excel (`.xlsx`) and PowerPoint (`.pptx`) files open full screen in an office editor that runs in your browser. Your server needs nothing extra for it.

- Your edits save on their own a few seconds after you stop typing. The top bar shows **Edited**, **Saving…** and **Saved**.
- **Back** waits for the last save. If a save fails, the top bar says why. Staaash tries again by itself when the connection or the server failed. Press **Try again** to retry right away, or after you fix another cause, like a full quota.
- While edits aren't saved, **Download** gives you the file as it is on screen. Back asks before leaving with unsaved edits and offers **Download my edits**. Closing the tab asks too.
- Each time you open a file and edit it, Staaash keeps one [older version](#older-versions), plus one more for each half hour you keep editing, not one per save.
- If the file changed somewhere else while you were editing, your edits go into a copy next to it, like `report (1).docx`, and you keep editing the copy.
- OpenDocument files (`.odt`, `.ods`, `.odp`) and old Office files (`.doc`, `.xls`, `.ppt`) open read-only. **Edit as .docx**, **.xlsx** or **.pptx** makes a copy in the newer format and opens it. The original stays as it is.
- A PDF has **Edit** in the PDF viewer, which opens it in the same editor. **Back** returns to the PDF.
- Files in Locked open read-only, and so do files over 128 MB.
- If the editor can't open a file, you get **Open on this computer** and **Download** instead. That happens to Word files with a linked picture, and to Word files with ruby text (furigana) or tables nested very deep, which the editor would change when saving.

## Get things back

**Move to trash** does not delete a file. It waits in **Trash**, which shows how many days are left before it goes for good. That is 30 days unless your owner changed it.

- Click **Restore** to put an item back where it was.
- Open the **⋯** menu on a file and click **Delete forever** to remove it now.
- **Empty trash** removes everything in the trash, folders too. It is on the Trash page and in **Settings → Storage**.

### Older versions

When you upload a file whose name is already taken, Staaash asks whether to **Replace** it or **Keep both**. Keep both saves the upload with a number added, like `notes (1).txt`. When several names clash, you can also **Skip** a file, or turn on the switch to give the same answer for the rest.

When you replace or edit a file, or the desktop app, a script or an AI app does, Staaash keeps the old content as an older version. Uploading the exact same content again makes no new version. Open a file's details with the **i** button or the **i** key, and look under **Versions**.

- **Restore** makes that version the file's content again. The content it replaces becomes a version too, so nothing is lost.
- The **⋯** menu next to a version can **Download** it or **Delete** it for good.
- The [office editor](#edit-office-files) keeps the content from before your first edit in it. That version is marked **Kept** and stays until you delete it, however old it gets. Coming in v2.3.0.

Each version stays 30 days after it is replaced, unless your owner changed that. A file keeps at most its 100 newest versions, so a file saved very often loses its oldest versions sooner. Versions count toward your storage until they go. **Settings → Storage** shows how much they use and can delete them all at once. Moving a file to the trash keeps its versions, and deleting it for good deletes them too.

A version marked **Damaged** lost its content on disk, so it can only be deleted.

## Locked

**Locked**, just above **Trash** in the sidebar, keeps private files behind a PIN. What is inside never shows in search, **Recent**, **Favorites**, share links, the desktop app or keys.

Locked is a PIN lock, not encryption. Its files stay normal files on the server's disk, so whoever runs the server can still read them there. They live in a hidden `.staaash-locked` folder inside your folder in the library. If another app reads the library folder, such as a media server, exclude `.staaash-locked` there, or it shows them with no PIN.

- The first time, pick a PIN of 6 or more digits.
- To put things in, choose **Move to Locked** from the **⋯** menu or the selection bar, or drag them onto **Locked**. This needs no PIN. If a name is taken, the item gets a number, like `notes (1).txt`. Moving in deletes the item's share links and favorites.
- To take things out, open Locked and choose **Move out of Locked…**.
- You can copy things into Locked, but a copy of something in Locked stays in Locked. Coming in v2.3.0.
- Locked has its own **Trash** tab. Items restore back into Locked, and **Empty trash** there empties only Locked's trash.
- Locked closes after 15 minutes without a click or key press, or when you press **Lock**. Opening it in one browser doesn't open it anywhere else.
- After 5 wrong PINs, you wait 1 minute, then 5, then 15, then an hour for each wrong try.
- **Forgot PIN?** asks for your account password and lets you pick a new PIN. If you sign in without a password, it asks you to sign in with your single sign-on provider again instead. The provider asks you to sign in there again, even if it remembers you. Your files stay as they are.

To hide **Locked** from the sidebar, turn off **Show Locked in the sidebar** in **Settings → Appearance**. **Settings → Locked** then has **Open Locked**, and it is where you change your PIN.

Your settings live in [Your Account](/docs/your-account/).
