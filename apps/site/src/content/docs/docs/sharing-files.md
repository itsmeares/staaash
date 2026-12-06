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
- **Allow downloads.** Turn it off to hide the download buttons. Photos, videos, music, PDFs and text still open in the browser, so people can save them from there. It is not copy protection. 3D models and G-code then show only their picture, since the 3D view needs the whole file. (3D files open in shares from v2.2.0.)

## Share a folder

People who open a folder link can browse the folder and the folders inside it. They cannot see anything outside it.

## See and manage your links

Open **Shared** in the sidebar. It lists your links, with turned-off and expired ones folded below. Open a link's menu and choose **Manage link** to open its share window, where you can change the expiry or turn it off. A turned-off or expired link offers **Share again** or **Delete**. The **Manage** button next to **Share links** in **Settings → Storage** opens the same list.

## Turn a link off

Open the share window, from the file's **Share** or from **Manage link** in **Shared**, and press **Turn off link**. Staaash asks "Turn off this link?". After you confirm, anyone who has the link can no longer open it. Your files stay where they are.

## What visitors see

A visitor sees a simple page with the file or folder. In a folder, photos and videos show as a gallery, and other files as a list below it. If a link expired or was turned off, the visitor sees a message saying so.

## Links that use your domain name

Share links use the address you open Staaash from. If you run Staaash behind a domain, set `STAAASH_PUBLIC_URL` so links always use it. See [Reverse Proxy](/docs/reverse-proxy/).
