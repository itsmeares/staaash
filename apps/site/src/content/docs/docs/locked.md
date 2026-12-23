---
title: Locked
description: Keep private files behind a PIN.
---

**Locked**, just above **Trash** in the sidebar, keeps private files behind a PIN. What is inside never shows in search, **Recent**, **Favorites**, share links, the desktop app or keys.

Locked is a PIN lock, not encryption. Its files stay normal files on the server's disk, so whoever runs the server can still read them there. They live in a hidden `.staaash-locked` folder inside your folder in the library. If another app reads the library folder, such as a media server, exclude `.staaash-locked` there, or it shows them with no PIN.

![Picking a PIN for Locked](./images/locked-light.png)
![Picking a PIN for Locked](./images/locked-dark.png)

- The first time, pick a PIN of 6 or more digits.
- To put things in, choose **Move to Locked** from the **⋯** menu or the selection bar, or drag them onto **Locked**. This needs no PIN. If a name is taken, the item gets a number, like `notes (1).txt`. Moving in deletes the item's share links and favorites.
- To take things out, open Locked and choose **Move out of Locked…**.
- You can copy things into Locked, but a copy of something in Locked stays in Locked. <mark>Coming in v2.3.0</mark>
- Locked has its own **Trash** tab. Items restore back into Locked, and **Empty trash** there empties only Locked's trash.
- Locked closes after 15 minutes without a click or key press, or when you press **Lock**. Opening it in one browser doesn't open it anywhere else.
- After 5 wrong PINs, you wait 1 minute, then 5, then 15, then an hour for each wrong try.
- **Forgot PIN?** asks for your account password and lets you pick a new PIN. If you sign in without a password, it asks you to sign in with your single sign-on provider again instead. The provider asks you to sign in there again, even if it remembers you. Your files stay as they are.

To hide **Locked** from the sidebar, turn off **Show Locked in the sidebar** in **Settings → Appearance**. **Settings → Locked** then has **Open Locked**, and it is where you change your PIN.
