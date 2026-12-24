---
title: User Management
description: Invite people, set storage limits, give admin access, reset passwords, ask for two-step sign-in, and turn off or delete accounts.
---

You decide who can use your drive. This page is for the owner.

## The roles

| Role   | What they can do                                                                                                                                                                                                                                       |
| ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Owner  | The account that set up the instance. Runs the admin area.                                                                                                                                                                                             |
| Admin  | A person the owner gave **Admin access**. They can look at Overview, Users, Jobs and Maintenance, but they cannot change anything. Settings and every change still need the owner. Give it only to people you trust to see everyone's names and usage. |
| Member | A normal person. Has their own files, shares and settings.                                                                                                                                                                                             |

Everyone has a private space. The owner cannot read a member's files by being the owner.

## Invite someone

1. Open **Admin**, then **Users**, then press **Invite**.
2. Type their email.
3. Pick their **Role**: **Member** or **Admin**.
4. Optional: set a **Storage limit**. Leave it empty for no limit.
5. Type a password, or leave **Password** empty to generate one.
6. Keep **Change it at first sign-in** on, so they pick their own after the first sign-in.
7. Press **Invite**.

![The Invite window](./images/invite-light.png)
![The Invite window](./images/invite-dark.png)

Staaash shows the sign-in address, the email and the password **once**. Copy it and send it to them with a way you trust. Staaash does not send email, so you must give it to them yourself.

With [single sign-on](/docs/single-sign-on/), the invite form has a **Signs in with** choice: your provider's name, such as **Pocket ID**, or **Password**. Keep your provider, and Staaash shows a one-time invite link instead of a password.

## Change someone

Press a person in the list. You can change:

- their name and email
- their role
- their storage limit

Press **Save** to keep the changes, or **Discard** to put them back.

## Storage limits

A limit stops a person from storing more than it. The list shows each person's use, for example "8.1 MB of 5.0 GB". Raise a limit any time. If you lower it below what they already use, they keep their files but cannot upload more until they free space.

## Reset a password

1. Press the person, then **Reset password**.
2. Choose a new temporary password, or let Staaash make one.
3. Send it to them.

Resetting signs them out everywhere and deletes their keys. You can also sign out a single device, or delete a single key, from the same screen.

<mark>Coming in v2.3.0</mark> Their [passkeys](/docs/your-account/#passkeys) keep working. If someone else got into the account, turn on **Also delete their passkeys** in the same window.

## Two-step sign-in

<mark>Coming in v2.3.0</mark> Everyone can turn on [two-step sign-in](/docs/your-account/#two-step-sign-in) for themselves.

To ask it from everyone, open admin **Settings**, then **Sessions**, and turn on **Two-step sign-in for everyone**. People who do not have it yet, you too, set it up before they can open the drive again. A [passkey](/docs/your-account/#passkeys) never asks for a code, but they still set the codes up, because their password works too. People who sign in with [single sign-on](/docs/single-sign-on/) are not asked, because their provider does that part. Desktop apps and keys that are connected already keep working.

Someone lost their phone and their recovery codes? Press the person, then **Turn off** next to **Two-step sign-in**. Their password signs them in again, so first make sure that it is really them who asks. When it is on for everyone, they set it up again at the next sign-in.

If you are the one who is locked out, see [Troubleshooting](/docs/troubleshooting/#the-owner-lost-the-phone-for-two-step-sign-in).

## Clear a Locked PIN

People reset their own [Locked](/docs/locked/) PIN with **Forgot PIN?**, using their password or a new single sign-on sign-in. If someone still can't get back in, press the person, then **Clear PIN** next to **Locked PIN**. Their files stay in Locked, Staaash never shows you their names (they are still normal files on the server's disk), and they are signed out in every browser, so only someone who signs in again can pick the new PIN. Their desktop apps and keys keep working. The next time they open Locked they pick a new PIN and see that you cleared the old one. Your own PIN isn't listed here; use **Forgot PIN?** like everyone else. If passwords are off and your provider won't ask you to sign in again, set `OIDC_PASSWORD_LOGIN=true`, run `docker compose up -d`, and use your password on **Forgot PIN?**. You always have one from setup. Then turn passwords off again.

## Sign-in time

By default people stay signed in for a while and then sign in again. Change the time under admin **Settings**, **Sessions**. See [Configuration](/docs/configuration/).

## Turn off or delete someone

Press the person, then look under **Access**. Turn off is what other apps call disabling an account.

**Turn off** locks them out at once. They are signed out of every browser, desktop app and key, they can't sign in with a password or single sign-on, and their share links stop opening. Their files stay. **Turn on** lets them sign in again and brings their share links back. Desktop apps and keys have to be set up again.

**Delete account** works once they are turned off. Staaash lists what goes: their files and how much space they use (Locked and trash included), older versions, previews and share links. Type their email to confirm. A delete can't be undone.

Staaash removes the files in the background and the page shows **Deleting** until it is done. Then they are gone from the list, and their email is free for a new invite.

The delete stops before removing anything when their folders on the server hold files Staaash has no record of. Press **Delete anyway** to delete those too, or **Keep account** to keep everything with the account turned off. If one of their changes waits on the [storage check](/docs/storage-check/), fix it there, then press **Try again**.

With single sign-on and `OIDC_AUTO_REGISTER=true`, also remove them at your provider. A turned-off account keeps them out, but after a delete your provider could let them make a new, empty account.

The owner account can't be turned off or deleted. People can't delete their own account; they ask the owner.
