---
title: Family and other users
description: Invite people, set storage limits, reset passwords, and turn off or delete accounts.
---

Everyone you invite gets their own private space. Being the owner doesn't let you see their files in Staaash, but they are normal files on your server's disk, and people should know that.

## Invite someone

![The Invite window](./images/invite-light.png)
![The Invite window](./images/invite-dark.png)

Go to **Admin**, **Users** and press **Invite**. Type their email, and a storage limit if you want one.

Staaash then shows you their password once. Send it to them yourself, because Staaash doesn't send email. They choose their own when they first sign in.

With [single sign-on](/docs/single-sign-on/) you get a link to send instead.

The **Admin** role lets someone look at the admin area, where they see everyone's names and how much space they use. They can't change anything there. Only the owner can.

## Storage limits

Press a person to change their limit. If you set it below what they already use, nothing is deleted. They just can't add more until they make room.

Trash and older versions count too, so that's the first place to look when someone is full.

## Reset a password

Press the person, then **Reset password**, and send them the new one. They're signed out everywhere and their API keys are deleted.

If someone else got into the account, also turn on **Also delete their passkeys**.

## Two-step sign-in

People can [turn it on](/docs/signing-in/#two-step-sign-in) for themselves. To ask everyone for it, go to **Settings**, **Sessions** in the admin area and turn on **Two-step sign-in for everyone**. They set it up the next time they open the drive.

If someone lost both their phone and their recovery codes, press them, then **Turn off** next to **Two-step sign-in**. Make sure it's really them asking.

If you lost your own, [turn it off on the server](/docs/troubleshooting/#the-owner-lost-the-phone-for-two-step-sign-in).

## A forgotten Locked PIN

They can press **Forgot PIN?** and use their password. If that doesn't work, press the person and then **Clear PIN**. They're signed out of their browsers, and pick a new PIN the next time they open Locked. Their files stay in there.

## Turn off or delete someone

Press the person and look under **Access**.

**Turn off** locks them out right away. Their share links stop working too, but their files stay. If you turn them on again, the links work again. Desktop apps and API keys have to be set up again.

**Delete account** appears after you turn them off. It deletes all their files for good, and Staaash shows you what goes before you confirm.

If there are files in their folder that Staaash doesn't know about, it stops and asks first.

With single sign-on and `OIDC_AUTO_REGISTER=true`, remove them at your provider too. Otherwise they can sign in again and get a new, empty account.
