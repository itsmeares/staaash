---
title: Reach it from outside
description: Open your drive away from home with Tailscale, a VPN, a Cloudflare Tunnel or port forwarding.
---

If only you and your family use the drive, use [Tailscale](#tailscale). It takes five minutes and opens nothing on your router.

If you want to send share links to other people, they have to be able to reach your drive too. Then you need a [Cloudflare Tunnel](#cloudflare-tunnel) or [port forwarding](#port-forwarding).

:::caution[Never forward port 2113]
That port has no encryption, so passwords would cross the internet in the open. Docker opens it on every address your server has. On a rented server, or one with a public IPv6 address, set `STAAASH_PORT=127.0.0.1:2113` to close it.
:::

## Tailscale

[Tailscale](https://tailscale.com) puts your devices on one private network, wherever they are.

1. Install it on the server and sign in.
2. Install it on your phone and laptop, with the same account.
3. Run `tailscale ip -4` on the server. The address starts with `100.`
4. Open that address with `:2113` at the end, such as `http://100.101.102.103:2113`.

Tailscale encrypts the connection, so plain `http://` is fine here. Passkeys and the phone home screen app do need `https://`.

If you set `STAAASH_PORT=127.0.0.1:2113`, the last step fails, because the port only answers on the server itself. Open your proxy's address instead.

WireGuard or your router's own VPN works the same way. Connect, then open the address you use at home.

## Cloudflare Tunnel

A [tunnel](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/) gives your drive a public address without opening a port. Your domain has to use Cloudflare for its DNS.

1. In the Cloudflare dashboard, go to **Zero Trust**, **Networks**, **Tunnels**, and create one with **Cloudflared**.
2. Run the command it shows you on the server.
3. Add a public hostname, such as `drive.example.com`, with type `HTTP` and URL `localhost:2113`.
4. Set `STAAASH_PUBLIC_URL=https://drive.example.com` in `.env` and run `docker compose up -d`.

If `cloudflared` runs in Docker, put it on the same network as Staaash and use `staaash:2113` in step 3.

All your traffic goes through Cloudflare, so you're trusting them with it. Their terms also limit sites that mostly serve video, and don't say clearly how that applies to tunnels. For a drive full of films, use one of the other ways.

Big uploads are fine. Cloudflare's free plan stops anything over 100 MB in one go, but Staaash sends large files in smaller pieces.

## Port forwarding

Your router sends ports 80 and 443 to your server, and a [reverse proxy](/docs/reverse-proxy/) there adds HTTPS. You need a domain name that points at your home.

If your home address changes now and then, a dynamic DNS service keeps the name up to date. Some internet providers share one address between many homes (CGNAT). Port forwarding can't work there, so use one of the other two.
