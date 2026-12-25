import { afterEach, describe, expect, it, vi } from "vite-plus/test";

vi.mock("@/server/auth/service", () => ({
  authService: {
    getSession: vi.fn(),
  },
}));

const loadSessionModule = async ({
  nodeEnv = "test",
  secureCookies,
}: {
  nodeEnv?: "development" | "test" | "production";
  secureCookies?: boolean;
}) => {
  vi.resetModules();
  vi.doMock("@/lib/env", () => ({
    env: {
      NODE_ENV: nodeEnv,
      SECURE_COOKIES: secureCookies,
    },
  }));

  return import("@/server/auth/session");
};

const requestContext = (url: string, headers?: HeadersInit) => ({
  url,
  headers: new Headers(headers),
});

describe("auth session cookies", () => {
  afterEach(() => {
    vi.doUnmock("@/lib/env");
  });

  it("builds a secure session cookie when SECURE_COOKIES is true", async () => {
    const { buildSessionCookie, SESSION_COOKIE_NAME } = await loadSessionModule(
      {
        secureCookies: true,
      },
    );
    const expiresAt = new Date("2026-05-11T12:00:00.000Z");
    // Hono throws on a cookie that lasts longer than 400 days.
    const { expires } = buildSessionCookie(
      "session-token",
      new Date(Date.now() + 500 * 86_400_000),
    );
    expect(expires.getTime()).toBeLessThanOrEqual(
      Date.now() + 400 * 86_400_000,
    );

    expect(buildSessionCookie("session-token", expiresAt)).toEqual({
      name: SESSION_COOKIE_NAME,
      value: "session-token",
      httpOnly: true,
      sameSite: "lax",
      secure: true,
      path: "/",
      expires: expiresAt,
    });
  });

  it("builds a cleared session cookie", async () => {
    const { buildClearedSessionCookie, SESSION_COOKIE_NAME } =
      await loadSessionModule({
        secureCookies: false,
      });

    expect(buildClearedSessionCookie()).toEqual({
      name: SESSION_COOKIE_NAME,
      value: "",
      httpOnly: true,
      sameSite: "lax",
      secure: false,
      path: "/",
      expires: new Date(0),
      maxAge: 0,
    });
  });

  it("lets SECURE_COOKIES=false override HTTPS requests", async () => {
    const { buildSessionCookie } = await loadSessionModule({
      secureCookies: false,
    });
    const expiresAt = new Date("2026-05-11T12:00:00.000Z");

    expect(
      buildSessionCookie(
        "session-token",
        expiresAt,
        requestContext("http://staaash:2113/api/auth/sign-in", {
          "x-forwarded-proto": "https",
        }),
      ),
    ).toMatchObject({
      secure: false,
    });
  });

  it("uses non-secure cookies for plain HTTP requests without an override", async () => {
    const { buildSessionCookie } = await loadSessionModule({
      nodeEnv: "production",
    });
    const expiresAt = new Date("2026-05-11T12:00:00.000Z");

    expect(
      buildSessionCookie(
        "session-token",
        expiresAt,
        requestContext("http://46.1.113.7:2113/api/auth/sign-in"),
      ),
    ).toMatchObject({
      secure: false,
    });
  });

  it("uses secure cookies for forwarded HTTPS requests without an override", async () => {
    const { buildThemeCookie } = await loadSessionModule({
      nodeEnv: "production",
    });

    expect(
      buildThemeCookie(
        "dark",
        requestContext("http://staaash:2113/api/user/preferences", {
          "x-forwarded-proto": "https",
        }),
      ),
    ).toEqual({
      // index.html reads this name before the app loads.
      name: "staaash_theme",
      value: "dark",
      httpOnly: false,
      sameSite: "lax",
      secure: true,
      path: "/",
      maxAge: 60 * 60 * 24 * 400,
    });
  });

  it("falls back to secure cookies in production when no request is passed", async () => {
    const { buildThemeCookie } = await loadSessionModule({
      nodeEnv: "production",
    });

    expect(buildThemeCookie("dark")).toMatchObject({ secure: true });
  });
});
