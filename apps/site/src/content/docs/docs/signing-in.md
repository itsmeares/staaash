---
title: Signing in
description: Passkeys, two-step sign-in, passwords, and signing out a lost phone or computer.
---

All of this is in **Settings**, under your picture in the top right corner.

## Passkeys

A passkey signs you in with your fingerprint, your face or your device's PIN. Press **Add** next to **Passkeys** and follow your browser. Your password keeps working too.

You only see this if your drive has a domain name with `https://`. Each passkey belongs to one address, so if your drive moves to a new one, sign in with your password and add another.

## Two-step sign-in

With this on, your password isn't enough. You also need a 6-digit code from an app on your phone, such as Google Authenticator, 2FAS or your password manager.

1. Press **Turn on** next to **Two-step sign-in**.
2. Scan the QR code with that app and type the code it shows.
3. Save the ten recovery codes somewhere other than your phone. You only see them once.

If you lose your phone, press **Use a recovery code** on the sign-in page. Each one works once. Without those, the owner can [turn it off for you](/docs/user-management/#two-step-sign-in).

Getting a new phone? Under **Manage**, choose **Use another app** while you still have the old one.

Passkeys, single sign-on and API keys don't ask for a code.

## Password

A new password signs you out everywhere else and deletes your API keys. Your passkeys stay.

If you forgot it, ask the owner for a new one. Staaash doesn't send email, so there's no reset link.

## Lost a phone or computer?

**Signed in** lists every browser, desktop app and key that can open your account. Press **Sign out** next to the one you lost. **Sign out everywhere else** ends them all, your API keys too.

If the lost device had a passkey, delete that under **Passkeys**, **Manage** as well.
