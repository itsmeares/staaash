---
title: Single sign-on
description: Let people sign in with Pocket ID, Authentik, Authelia, Keycloak or another OIDC provider.
---

If you already run something like [Pocket ID](https://pocket-id.org), people can use that account for Staaash too. Any provider with OpenID Connect (OIDC) works.

## 1. Add Staaash to your provider

First set `STAAASH_PUBLIC_URL` in `.env`, for example to `https://drive.example.com`. Then make a client at your provider with this callback URL:

```txt
https://drive.example.com/api/auth/oidc/callback
```

In Pocket ID that's **Administration**, **Clients**, **Add client**. Copy the client ID and the secret, because the secret is shown once. On the **Access** tab, choose who may sign in. A new client lets nobody in until you do.

Pocket ID only accepts `https://` callbacks. For a home network without HTTPS, set `ALLOW_INSECURE_CALLBACK_URLS=true` on Pocket ID.

## 2. Tell Staaash about it

Add this to `.env` and run `docker compose up -d`:

```dotenv
OIDC_ISSUER_URL=https://id.example.com
OIDC_CLIENT_ID=paste-the-client-id
OIDC_CLIENT_SECRET=paste-the-client-secret
OIDC_PROVIDER_NAME=Pocket ID
```

The sign-in page now has a **Sign in with Pocket ID** button. If a setting is wrong, Staaash doesn't start, and `docker compose logs staaash` names it.

The issuer address looks different for each provider:

| Provider  | Issuer address                                   | Also                                                                |
| --------- | ------------------------------------------------ | ------------------------------------------------------------------- |
| Authentik | `https://auth.example.com/application/o/<slug>/` | Keep the slash at the end.                                          |
| Authelia  | `https://auth.example.com`                       | Set `token_endpoint_auth_method: client_secret_post` on the client. |
| Keycloak  | `https://keycloak.example.com/realms/<realm>`    | For admin groups, add a **Group Membership** mapper named `groups`. |

## 3. Connect people

Staaash never matches people by email alone, so each account has to be connected once.

- **You and anyone with a password:** sign in as usual, open **Settings**, and press **Connect** next to the provider's name.
- **New people:** go to **Admin**, **Users**, **Invite**. Leave **Signs in with** on your provider and send them the link. It works once, for 7 days.

To skip invites, set `OIDC_AUTO_REGISTER=true`. Anyone your provider lets in then gets an account the first time they sign in, so check who that is.

The desktop app needs nothing extra. It signs in through the browser.

## Turn off passwords

Set `OIDC_PASSWORD_LOGIN=false` and only the provider's button is left. Passkeys in Staaash go away too.

:::caution[Connect your own account first]
Otherwise you lock yourself out. The same happens when your provider is down. To get back in, set `OIDC_PASSWORD_LOGIN=true` and run `docker compose up -d`.
:::

## Remove someone

Removing them at your provider only stops the next sign-in. Browsers and desktop apps that are already signed in stay that way, so [turn off the account](/docs/user-management/#turn-off-or-delete-someone) in Staaash too.

## All settings

| Setting                         | What it does                                                             | Default |
| ------------------------------- | ------------------------------------------------------------------------ | ------- |
| `OIDC_ISSUER_URL`               | Your provider's address                                                  |         |
| `OIDC_CLIENT_ID`                | The client ID                                                            |         |
| `OIDC_CLIENT_SECRET`            | The secret. Leave it out for a public client.                            |         |
| `OIDC_PROVIDER_NAME`            | The name on the button                                                   | `SSO`   |
| `OIDC_AUTO_REGISTER`            | Makes an account at the first sign-in                                    | `false` |
| `OIDC_DEFAULT_STORAGE_LIMIT_GB` | Storage limit for those accounts                                         | None    |
| `OIDC_ADMIN_GROUP`              | People in this group can look at the admin area, checked at each sign-in |         |
| `OIDC_PASSWORD_LOGIN`           | `false` turns off passwords                                              | `true`  |
