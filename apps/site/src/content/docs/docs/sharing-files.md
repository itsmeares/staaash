---
title: Sharing Files
description: Share a file or folder by link, with a password, an end date or downloads turned off.
---

A share link lets someone open a file or folder without an account. You choose how long it works, and you can turn it off at any time.

## Share something

1. Find the file or folder in your drive.
2. Open its menu and choose **Share**.
3. Press **Create link**, then **Copy link**. Send it to the person.

Anyone with the link can open it, unless you set a password. Treat the link like a key.

## Choose how it works

In the share window you can set:

- **Expires.** When the link stops working. Pick a preset or choose a date and time. Your owner sets the longest time a link may last.
- **Password.** Turn it on and type a password. People must type it to open the link.
- **Allow downloads.** Turn it off to hide the download buttons. Photos, videos, music, PDFs and text still open in the browser, so people can save them from there. It is not copy protection. 3D models and G-code then show only their picture, since the 3D view needs the whole file.

## Share a folder

People who open a folder link can browse the folder and the folders inside it. They cannot see anything outside it.

## Collect files with an upload-only link

An upload-only link lets people send files to one of your folders. They do not need an account, and they never see what is in the folder.

1. Open the folder's menu and choose **Share**.
2. Pick **Upload only**, then press **Create link**.
3. Copy the link and send it.

In the share window you can also set:

- **Ask for their name.** **Optional** by default. Each sender's files go into a folder with the name they type. Choose **Required** to make the name a must, or **Don't ask** to put every file straight into your folder.
- **Size limit.** The most the link takes in total. Leave it empty for no limit. Files sent through the link also count toward your own storage limit.
- **Title** and **Note.** The title replaces the folder name on the visitor's page and in link previews. Use the note to say what to send. The page never shows your name.

Visitors can send files and whole folders. A file never replaces one already there: if the name is taken, the new file gets a free name, and a sent folder never merges into an existing one. Visitors can stop a file while it is sending, but cannot delete it afterwards.

The share window and **Shared** show how many files arrived and when the last one came. To switch a folder link between **View** and **Upload only**, pick the other mode. Staaash makes a new link, and the old one stops working.

## See and manage your links

Open **Shared** in the sidebar. It lists your links, with turned-off and expired ones folded below. Open a link's menu and choose **Manage link** to open its share window, where you can change the expiry or turn it off. A turned-off or expired link offers **Share again** or **Delete**. The **Manage** button next to **Share links** in **Settings → Storage** opens the same list.

## Turn a link off

Open the share window, from the file's **Share** or from **Manage link** in **Shared**, and press **Turn off link**. Staaash asks "Turn off this link?". After you confirm, anyone who has the link can no longer open it. Your files stay where they are.

## What visitors see

A visitor sees a simple page with the file or folder. In a folder, photos and videos show as a gallery, and other files as a list below it. Word, Excel, PowerPoint and OpenDocument files open read-only in the office editor, unless downloads are turned off. Coming in v2.3.0. If a link expired or was turned off, the visitor sees a message saying so.

## Links that use your domain name

Share links use the address you open Staaash from. If you run Staaash behind a domain, set `STAAASH_PUBLIC_URL` so links always use it. See [Reverse Proxy](/docs/reverse-proxy/).
