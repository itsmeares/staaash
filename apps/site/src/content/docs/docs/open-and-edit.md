---
title: Open and edit files
description: Look at photos, videos, PDFs and 3D prints, and edit text and office files in the browser.
---

Click a file to open it. The arrow keys go to the next one in the folder.

## Office files

![A spreadsheet with a chart open in the office editor](../../../../../../design/Screenshots/office-light.jpg)
![A spreadsheet with a chart open in the office editor](../../../../../../design/Screenshots/office-dark.jpg)

Word, Excel and PowerPoint files (`.docx`, `.xlsx`, `.pptx`) open in an editor in your browser and save by themselves. The top bar says **Saved** when your changes are on the server. If saving fails, it says why, and **Download** gives you the file as you see it.

The version from before you started is kept as an [older version](/docs/using-the-drive/#older-versions) until you delete it.

Two people can't work in the same file together. If somebody else changed it while you had it open, your changes go into a copy next to it, like `report (1).docx`.

Some files only open for reading:

- Older formats and OpenDocument files, such as `.doc` or `.ods`. **Edit as .docx** makes a new copy you can edit.
- Files over 128 MB, and files in Locked.

You can also fill in PDF forms. Open the PDF and press **Edit**. **Edit Text** is turned off for now, because it could lose words when saving. Use **Text Box** to add new text.

## Text files

![A Markdown file with its text on the left and the result on the right](./images/text-editor-light.png)
![A Markdown file with its text on the left and the result on the right](./images/text-editor-dark.png)

Open a text, Markdown or CSV file and press **Edit**. These don't save by themselves, so press <kbd>Ctrl</kbd> <kbd>S</kbd>.

If your browser closes first, open the file and press **Edit** again. Staaash usually still has what you typed and offers to **Restore** it.

If the file changed somewhere else while you were typing, you see both versions side by side and choose what to keep.

Files over 16 MB can't be edited here.

## Photos

Camera RAW, HEIC and TIFF photos open too. The server makes a picture of each one first, which takes a few seconds after the upload. **Download** always gives you the original.

If a RAW photo from a brand-new camera doesn't open, the reader in Staaash doesn't know that camera yet.

## Videos and music

If your browser can't play a video, the server makes a copy that it can play. The first time, you may have to wait for that.

In a video or song, the arrow keys jump 5 seconds. Hold <kbd>Shift</kbd> to go to the next file instead. On a phone, double-tap the side of a video to jump 10 seconds.

Press <kbd>I</kbd> while a song plays to move it to the corner. It keeps playing while you look around.

## 3D prints

STL, 3MF, OBJ and GLB files open as a model you can turn. STL and 3MF also show their size in millimetres.

G-code shows the picture and print time your slicer saved in it.

Models over 256 MB or 5 million triangles are too big to show.

## In your own programs

With the desktop app, **Open on this computer** opens a file in the program you normally use and [saves your changes back](/docs/desktop-app/#open-files-from-the-drive) to the drive.
