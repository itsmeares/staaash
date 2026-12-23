---
title: Your Account
description: Your profile, password, two-step sign-in, passkeys, appearance, time zone, storage, signed-in devices and PIN.
---

Click your picture in the top right corner, then **Settings**. The same menu has **Keyboard shortcuts**, **Get the desktop app** and **Sign out**.

![The Appearance settings](./images/account-settings-light.png)
![The Appearance settings](./images/account-settings-dark.png)

Changes in Appearance and Date and time wait for you to press **Save**. **Reset to defaults** puts a group back the way it started.

## Profile

- **Edit** changes your name and photo. **Upload photo** picks a picture, and **Remove photo** goes back to your initials.
- **Change** next to **Password** sets a new password of at least 12 characters. All your other devices are signed out when you do, and your keys are deleted.
- **Turn on** next to **Two-step sign-in** asks for a code from your phone after your password. See [Two-step sign-in](#two-step-sign-in). <mark>Coming in v2.3.0</mark>
- **Add** next to **Passkeys** lets your fingerprint, face or screen lock sign you in. See [Passkeys](#passkeys). <mark>Coming in v2.3.0</mark>
- If your drive uses [single sign-on](/docs/single-sign-on/), **Connect** next to the provider's name lets you sign in with it. **Disconnect** shows only while you also have a password.
- **Role** shows whether you are the owner or a member.

Your email address is your sign-in name. Only the owner can change it, in **Admin → Users**.

## Two-step sign-in

<mark>Coming in v2.3.0</mark> With two-step sign-in, your password alone does not open your drive. Staaash also asks for a code of 6 digits from an app on your phone. Any authenticator app works, such as Google Authenticator, Authy, 2FAS, or the one in your password manager.

1. Open **Settings**, and press **Turn on** next to **Two-step sign-in**.
2. Scan the QR code with the app. On your phone, press **Open in an app on this phone**. If neither works, press **Can't scan it?** and copy the key into the app.
3. Type the code that the app shows. The last digit turns it on.
4. Save the ten recovery codes, for example in your password manager or on paper. Staaash shows them once.

A recovery code signs you in without your phone. On the sign-in page, press **Use a recovery code**. Each one works once, and Settings shows how many are left.

Under **Manage**:

- **New recovery codes** makes ten new ones. The old ones stop working.
- **Use another app** shows a new QR code, for a new phone. The old app works until you type the first code from the new one.
- **Turn off** goes back to the password alone. It is not there when the owner asks everyone to use two-step sign-in.

Browsers and desktop apps that are signed in already stay signed in. API keys and single sign-on never ask for a code. If you lost your phone and your recovery codes, ask the owner to [turn it off for you](/docs/user-management/#two-step-sign-in).

## Passkeys

<mark>Coming in v2.3.0</mark> A passkey signs you in with your fingerprint, your face, or the PIN of your device. You type no email, no password and no code. Phones, computers, security keys and most password managers can hold one.

1. Open **Settings**, and press **Add** next to **Passkeys**.
2. Follow the window of your browser or device.

From then on, the sign-in page has **Sign in with a passkey**. Your password keeps working too.

**Manage** lists your passkeys and when each was last used. **Delete** ends one. Delete it on your device too, or it keeps offering it.

- Passkeys need HTTPS and a domain name, such as `https://drive.example.com`. At an address like `http://192.168.1.10:2113`, Staaash does not offer them. See [Reverse Proxy](/docs/reverse-proxy/).
- A passkey works only at the address where you made it. If your drive moves to a new address, sign in with your password and add a new one.
- A new password that you set yourself keeps your passkeys. When the owner resets your password, they can choose to delete them too.
- When only [single sign-on](/docs/single-sign-on/) is allowed, there are no passkeys here. Your provider may have its own.

## Appearance

- **System**, **Light** or **Dark**. System follows your computer.
- **Show what's inside folders** lets photos peek out of folders in grid view.
- **Show pins in the sidebar** shows the items you pinned from **Favorites**.
- **Show Locked in the sidebar** shows [Locked](/docs/locked/) above Trash.
- **Start page** is **Home** or **Files**.
- **Lists open in** picks list or grid view for pages you have not switched yourself.

## Date and time

- **Time zone** sets the zone for the dates and times you see. **Automatic** follows your browser.
- **Clock** is **24-hour** or **12-hour**.

## Storage

Shows how much space you use, split into photos, videos, music, documents and trash. If the owner gave you a limit, it shows that too.

- **Empty trash** removes everything in your trash for good.
- **Older versions** shows how much space they use. **Delete all** removes them for good.
- **Share links** counts your live links. **Manage** opens the **Shared** page.

## Signed in

Every browser and desktop app signed in to your account, with when it was last seen. **This browser** marks the one you are using.

- **Sign out** next to a device ends that one.
- **Sign out everywhere else** ends all of them except this browser.
- Each one shows the network address it last used.

Sign out a lost phone or computer here. To add the desktop app, see [Desktop App](/docs/desktop-app/).

**Keys** lists the keys you made for AI apps and scripts, with when each was last used and when it ends. **New key** makes one, and **Delete** ends one. **Sign out everywhere else** deletes your keys too. See [API Keys and AI Apps](/docs/api-keys/).

## Locked

**Change PIN** sets a new PIN for [Locked](/docs/locked/). When Locked is hidden from the sidebar, **Open Locked** takes you there.

## Updates

Only the owner sees this. **Tell me about new versions** shows a note in the sidebar and a short announcement when a new Staaash version is out. To install it, see [Updating](/docs/updating/).
