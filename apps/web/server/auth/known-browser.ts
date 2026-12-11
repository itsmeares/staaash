import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

import {
  type CookieRequestContext,
  resolveSecureCookie,
} from "@/server/cookie-security";
import { getAuthSecret } from "@/server/settings";

/**
 * Marks a browser that signed in to an account before. Its wrong passwords
 * count apart from everyone else's, so a stranger's guesses can't make the
 * account's own browsers wait. It never signs anyone in.
 */
export const KNOWN_BROWSER_COOKIE_NAME = "staaash_browser";

export type KnownBrowser = { userId: string; browserId: string };

const sign = async (userId: string, browserId: string) =>
  createHmac("sha256", await getAuthSecret())
    .update(`known-browser:${userId}.${browserId}`)
    .digest();

export const readKnownBrowser = async (
  cookie: string | undefined,
): Promise<KnownBrowser | null> => {
  const [userId, browserId, signature, extra] = cookie?.split(".") ?? [];
  if (!userId || !browserId || !signature || extra !== undefined) return null;
  const expected = await sign(userId, browserId);
  const actual = Buffer.from(signature, "base64url");
  return actual.length === expected.length && timingSafeEqual(actual, expected)
    ? { userId, browserId }
    : null;
};

// shortcut: one account per browser; the last sign-in wins. Keep a list if
// people share one browser between accounts and get stuck waiting.
export const buildKnownBrowserCookie = async (
  userId: string,
  known: KnownBrowser | null,
  context?: CookieRequestContext,
) => {
  const browserId =
    known?.userId === userId
      ? known.browserId
      : randomBytes(16).toString("base64url");
  const signature = (await sign(userId, browserId)).toString("base64url");
  return {
    name: KNOWN_BROWSER_COOKIE_NAME,
    value: `${userId}.${browserId}.${signature}`,
    httpOnly: true,
    sameSite: "lax" as const,
    secure: resolveSecureCookie(context),
    path: "/",
    // Browsers cap cookies at 400 days.
    maxAge: 60 * 60 * 24 * 400,
  };
};
