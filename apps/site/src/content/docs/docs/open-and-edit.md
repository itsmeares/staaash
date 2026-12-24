---
title: Open and Edit Files
description: Look at photos, videos, PDFs and 3D prints, and change text and office files in the browser.
---

Click a file to open it. Photos, videos, music, PDFs, text files and 3D print files open right in the browser. Word, Excel, PowerPoint and OpenDocument files open in the [office editor](#edit-office-files). <mark>Coming in v2.3.0</mark> Use the arrow keys to go to the next file in the folder.

## Edit text files

![A Markdown file with its text on the left and the result on the right](./images/text-editor-light.png)
![A Markdown file with its text on the left and the result on the right](./images/text-editor-dark.png)

Text, Markdown and CSV files up to 16 MB can be edited in the browser. Open the file and click **Edit**, or choose **Edit** from the **⋯** menu. Click **Save** or press <kbd>Ctrl</kbd> <kbd>S</kbd> (<kbd>⌘</kbd> <kbd>S</kbd> on a Mac). Each save keeps the old content as an [older version](/docs/trash-and-versions/#older-versions).

- A CSV file up to 4 MB opens as a table. **Source** shows its text.
- While you edit a Markdown or CSV file, **Split** shows the text and the result side by side, and **Preview** shows only the result. Phones have **Edit** and **Preview**.
- Save before you close the tab. The browser asks first, and it also tries to keep unsaved changes: click **Edit** on the file again, then **Restore**. If the file changed since, click **Compare** instead. Typing since your last pause of a second may be missing, and nothing is kept when browser storage is full or turned off, or for files in [Locked](/docs/locked/).
- If the file changed somewhere else while you were editing, both versions show side by side. Take what you need from the saved version, then click **Save mine**. The arrow next to a change copies that part of the saved version into yours. On a phone they show in one column, with **Keep mine** and **Use saved** on each change. **Keep both** saves your text as a new file next to the saved one, and **Use saved version** drops your text.
- If the file was deleted while you were editing, your text stays on screen. **Save as a copy** saves it as a new file, at the top of **Files** if its folder is gone too.
- A file that isn't UTF-8 text, or that mixes Windows and Unix line breaks, can only be read. Saving it could change parts you never touched.

## Edit office files

<mark>Coming in v2.3.0</mark>

![A spreadsheet with a chart open in the office editor](../../../../../../design/Screenshots/office-light.jpg)
![A spreadsheet with a chart open in the office editor](../../../../../../design/Screenshots/office-dark.jpg)

Word (`.docx`), Excel (`.xlsx`) and PowerPoint (`.pptx`) files open full screen in an office editor that runs in your browser. Your server needs nothing extra for it.

- Your edits save on their own a few seconds after you stop typing. The top bar shows **Edited**, **Saving…** and **Saved**.
- **Back** waits for the last save. If a save fails, the top bar says why. Staaash tries again by itself when the connection or the server failed. Press **Try again** to retry right away, or after you fix another cause, like a full quota.
- While edits aren't saved, **Download** gives you the file as it is on screen. Back asks before leaving with unsaved edits and offers **Download my edits**. Closing the tab asks too.
- Each time you open a file and edit it, Staaash keeps one [older version](/docs/trash-and-versions/#older-versions), plus one more for each half hour you keep editing, not one per save.
- If the file changed somewhere else while you were editing, your edits go into a copy next to it, like `report (1).docx`, and you keep editing the copy.
- OpenDocument files (`.odt`, `.ods`, `.odp`) and old Office files (`.doc`, `.xls`, `.ppt`) open read-only. **Edit as .docx**, **.xlsx** or **.pptx** makes a copy in the newer format and opens it. The original stays as it is.
- A PDF has **Edit** in the PDF viewer, which opens it in the same editor. Click a form field to fill it in. **Back** returns to the PDF.
- Files in Locked open read-only, and so do files over 128 MB.
- If the editor can't open a file, you get **Open on this computer** and **Download** instead. That happens to Word files with a linked picture, and to Word files with ruby text (furigana) or tables nested very deep, which the editor would change when saving.

## Camera photos

Camera RAW photos (such as NEF, ARW, CR3, RAF and DNG), HEIC and TIFF photos open too. The server makes a JPEG of each one to show, which takes a few seconds after upload; until then the viewer says **Preparing preview**. **Download** always gives you the original file. A camera that came out after the server's RAW reader was last updated shows only **Download** until an update adds it.

## Videos and music

<mark>Coming in v2.3.0</mark> In a video or a song, the arrow keys skip 5 seconds instead. Hold <kbd>Shift</kbd> with an arrow key to go to the next file. On a phone, swipe a video to go to the next file, and double-tap its left or right side to skip 10 seconds.

The player keeps your volume for next time, and your speed until you reload the page. <kbd>Space</kbd> plays or pauses, <kbd>M</kbd> mutes, <kbd>F</kbd> opens a video full screen, and <kbd>&lt;</kbd> and <kbd>&gt;</kbd> change the speed. On a share link, click the player first.

Click beside a song, or press <kbd>I</kbd>, to move it to a small player in the corner. It keeps playing while you use the rest of the drive. Songs in Locked have no small player.

## 3D print files

STL, 3MF, OBJ and GLB files open in a 3D view. Drag to turn the model, and scroll or pinch to zoom. **Reset view** brings it back. STL and 3MF files show their size in millimetres on a grid of 10 mm squares. OBJ and GLB files don't say which unit they use, so they show no size. 3MF files show the filament colors saved in them, and a project with several build plates shows plate 1 first, with buttons for the others. On a phone, swipe in from the side of the screen to go to the next file, since a drag turns the model.

G-code opens on the picture the slicer saved in it, with the print time, filament, layer height, printer and material when the file names them. **Show G-code** shows the raw lines.

Lists show a picture of each 3D file and G-code file, the same way they show photo thumbnails. Staaash uses the picture the slicer saved, or draws the model when there is none. Models larger than 256 MB or with more than 5 million triangles are not shown, and compressed GLB files can't be read. Download those to open them in another app.

## Open a file on your computer

With the [desktop app](/docs/desktop-app/#open-files-from-the-drive), **Open on this computer** opens a file in a program on your computer and syncs your changes back to the drive.
