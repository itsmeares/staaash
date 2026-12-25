import {
  type CookieRequestContext,
  resolveSecureCookie,
} from "@/server/cookie-security";

export const SESSION_COOKIE_NAME = "staaash_session";
const THEME_COOKIE_NAME = "staaash_theme";

const baseCookie = (context?: CookieRequestContext) => ({
  name: SESSION_COOKIE_NAME,
  httpOnly: true,
  sameSite: "lax" as const,
  secure: resolveSecureCookie(context),
  path: "/",
});

// Browsers cap cookies at 400 days, and Hono refuses to set a longer one.
const COOKIE_MAX_AGE_SECONDS = 60 * 60 * 24 * 400;

export const buildSessionCookie = (
  value: string,
  expiresAt: Date,
  context?: CookieRequestContext,
) => ({
  ...baseCookie(context),
  value,
  expires: new Date(
    Math.min(expiresAt.getTime(), Date.now() + COOKIE_MAX_AGE_SECONDS * 1000),
  ),
});

export const buildClearedSessionCookie = (context?: CookieRequestContext) => ({
  ...baseCookie(context),
  value: "",
  expires: new Date(0),
  maxAge: 0,
});

export const buildThemeCookie = (
  theme: string,
  context?: CookieRequestContext,
) => ({
  name: THEME_COOKIE_NAME,
  value: theme,
  httpOnly: false,
  sameSite: "lax" as const,
  secure: resolveSecureCookie(context),
  path: "/",
  maxAge: COOKIE_MAX_AGE_SECONDS,
});
