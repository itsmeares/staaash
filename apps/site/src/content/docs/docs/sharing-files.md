---
title: Sharing Files
description: Share a file or folder by link, with a password, an end date or downloads turned off.
---

A share link lets someone open a file or folder without an account. You choose how long it works, and you can turn it off at any time.

## Share something

1. Find the file or folder in your drive.
2. Open its menu and choose **Share**.
3. Press **Create link**. For a folder, pick what people can do instead.
4. Press **Copy link** and send it to the person.

Anyone with the link can open it, unless you set a password. Treat the link like a key.

To open the link on a phone, press the QR code button next to **Copy link** and scan the code. **Save picture** saves the code for printing, and the button next to it copies the code as a picture. Browsers only allow that copy over HTTPS. <mark>Coming in v2.3.0</mark>

## Choose what people can do

A file link shows the file. A folder link does one of three things:

- **View.** People see what is in the folder and the folders inside it. They cannot see anything outside it.
- **View and upload.** People see the folder and add files to the folder they have open. <mark>Coming in v2.3.0</mark>
- **Upload only.** People send files and never see what is in the folder.

Nobody needs an account. Visitors can never rename, replace or delete anything.

You can change this later in the share window, and the address stays the same. Only a link that stops being **Upload only** gets a new address, and the old one stops working. That way, people who could only send files never see the folder. The window tells you before it does this.

## Make more than one link

A file or folder can have as many links as you want, each with its own settings. Give your family a link to look, and the builder one to add files. Open the share window and press **Add link**. Turning one off leaves the others working. <mark>Coming in v2.3.0</mark>

![The share window of a folder with two links](./images/share-window-light.png)
![The share window of a folder with two links](./images/share-window-dark.png)

Give each link a **Name** to tell them apart. Visitors never see it.

## Choose how it works

Open a link in the share window to set:

- **Open until.** When the link stops working. A new link lasts 30 days. Pick a preset or choose a date and time.
- **Password.** Turn it on and type a password. People must type it to open the link.
- **Allow downloads.** Turn it off to hide the download buttons. Photos, videos, music, PDFs and text still open in the browser, so people can save them from there. It is not copy protection. 3D models and G-code then show only their picture, since the 3D view needs the whole file.

## Collect files

Links with **View and upload** and **Upload only** have a few more settings:

- **Ask for their name.** Each sender's files go into a folder with the name they type. **Upload only** starts with **Optional**, and **View and upload** with **No**, which puts every file straight into the folder.
- **Size limit.** The most the link takes in total. Leave it empty for no limit. Files sent through the link also count toward your own storage limit.
- **Note on the page.** Use it to say what to send. The page never shows your name.
- **Title on the page.** For **Upload only**. It replaces the folder name on the visitor's page and in link previews.

Visitors can send files and whole folders. A file never replaces one already there: if the name is taken, the new file gets a free name, and a sent folder never merges into an existing one. Visitors can stop a file while it is sending, but cannot delete it afterwards.

The share window and **Shared** show how many files arrived.

## See and manage your links

Open **Shared** in the sidebar. It lists your links, what people can do with each and when the last file came in, with turned-off and expired links folded below. Open a link's menu and choose **Manage link** to change it or turn it off. A turned-off or expired link offers **Share again** or **Delete**. The **Manage** button next to **Share links** in **Settings → Storage** opens the same list.

## Turn a link off

Open the link in the share window and press **Turn off**. Staaash asks "Turn off this link?". After you confirm, anyone who has the link can no longer open it. Your files stay where they are.

## What visitors see

![A shared folder as a visitor sees it](../../../../../../design/Screenshots/share-light.jpg)
![A shared folder as a visitor sees it](../../../../../../design/Screenshots/share-dark.jpg)

A shared folder looks like the drive, as a grid or a list. Files open on top of it, and Back closes them. Word, Excel, PowerPoint and OpenDocument files open read-only in the office editor, unless downloads are turned off. <mark>Coming in v2.3.0</mark> If a link expired or was turned off, the visitor sees a message saying so.

## Links that use your domain name

Share links use the address you open Staaash from. If you run Staaash behind a domain, set `STAAASH_PUBLIC_URL` so links always use it. See [Reverse Proxy](/docs/reverse-proxy/).
