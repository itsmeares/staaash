import { createHmac, timingSafeEqual } from "node:crypto";
import type { Context } from "hono";
import { getCookie } from "hono/cookie";

import { resolveSecureCookie } from "@/server/cookie-security";
import { getAuthSecretSync } from "@/server/settings";

const SHARE_ACCESS_COOKIE_NAME = "staaash_share_access";

/** The link in this address, and the cookie of whoever unlocked it. */
export const shareLinkOf = (c: Context) => ({
  token: c.req.param("token")!,
  shareAccessCookieValue: getCookie(c, SHARE_ACCESS_COOKIE_NAME) ?? null,
});

export const buildShareAccessFingerprint = ({
  shareId,
  tokenLookupKey,
  passwordHash,
}: {
  shareId: string;
  tokenLookupKey: string;
  passwordHash: string;
}) =>
  createHmac("sha256", getAuthSecretSync())
    .update(":share-access-fingerprint:")
    .update(shareId)
    .update(":")
    .update(tokenLookupKey)
    .update(":")
    .update(passwordHash)
    .digest("base64url");

const baseCookie = (request: Pick<Request, "headers" | "url">) => ({
  name: SHARE_ACCESS_COOKIE_NAME,
  httpOnly: true,
  sameSite: "lax" as const,
  secure: resolveSecureCookie(request),
});

/** The fingerprint is signed and covers the password, so it is the cookie. */
export const buildShareAccessCookie = (
  { accessFingerprint, token }: { accessFingerprint: string; token: string },
  request: Pick<Request, "headers" | "url">,
) => ({
  ...baseCookie(request),
  path: `/s/${encodeURIComponent(token)}`,
  value: accessFingerprint,
});

export const verifyShareAccessCookie = ({
  cookieValue,
  shareId,
  tokenLookupKey,
  passwordHash,
}: {
  cookieValue: string | null | undefined;
  shareId: string;
  tokenLookupKey: string;
  passwordHash: string | null;
}) => {
  if (!passwordHash || !cookieValue) return false;
  const actual = Buffer.from(cookieValue);
  const expected = Buffer.from(
    buildShareAccessFingerprint({ shareId, tokenLookupKey, passwordHash }),
  );
  return actual.length === expected.length && timingSafeEqual(actual, expected);
};
