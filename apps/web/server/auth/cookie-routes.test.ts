import { afterEach, describe, expect, it, vi } from "vite-plus/test";

const { bootstrap, getSession, revokeSession, savePreferences, signIn } =
  vi.hoisted(() => ({
    bootstrap: vi.fn(),
    getSession: vi.fn(),
    revokeSession: vi.fn(),
    savePreferences: vi.fn(),
    signIn: vi.fn(),
  }));

vi.mock("@/server/auth/service", () => ({
  authService: {
    bootstrap,
    getSession,
    revokeSession,
    savePreferences,
    signIn,
  },
}));

const expiresAt = new Date("2026-05-11T12:00:00.000Z");
const completedPreferences = {
  theme: "dark",
  timeZone: "UTC",
  showUpdateNotifications: true,
  onboardingCompletedAt: new Date("2026-05-10T12:00:00.000Z"),
};

const makeAuthResult = (sessionToken: string, preferences: unknown = null) => {
  const user = makeAuthUser(preferences);

  return {
    sessionToken,
    user,
    session: makeSession(user),
  };
};

const makeAuthUser = (preferences: unknown = null) => ({
  id: "user-1",
  email: "owner@example.com",
  storageId: "owner",
  displayName: "Owner",
  avatarUrl: null,
  isOwner: true,
  isAdmin: true,
  role: "owner",
  passwordChangeRequiredAt: null,
  temporaryPasswordIssuedAt: null,
  temporaryPasswordIssuedByUserId: null,
  storageLimitBytes: null,
  preferences,
  createdAt: new Date("2026-05-10T12:00:00.000Z"),
  updatedAt: new Date("2026-05-10T12:00:00.000Z"),
});

const makeSession = (user = makeAuthUser(completedPreferences)) => ({
  id: "session-1",
  expiresAt,
  userAgent: null,
  ipAddress: null,
  lastSeenAt: new Date("2026-05-10T12:00:00.000Z"),
  createdAt: new Date("2026-05-10T12:00:00.000Z"),
  updatedAt: new Date("2026-05-10T12:00:00.000Z"),
  user,
});

const completedSession = (theme = "dark") =>
  makeSession(
    makeAuthUser({
      ...completedPreferences,
      theme,
    }),
  );

const plain = (path: string, body?: object, headers?: HeadersInit) =>
  new Request(`http://46.1.113.7:2113${path}`, {
    method: "POST",
    headers: {
      accept: "application/json",
      "content-type": "application/json",
      host: "46.1.113.7:2113",
      ...headers,
    },
    body: JSON.stringify(body),
  });

const behindHttps = (path: string, body?: object, headers?: HeadersInit) =>
  plain(path, body, {
    host: "staaash.example.com",
    "x-forwarded-proto": "https",
    ...headers,
  });

describe("auth cookie routes", () => {
  afterEach(() => {
    vi.clearAllMocks();
    vi.resetModules();
  });

  it.each([
    {
      path: "/api/auth/setup",
      body: {
        instanceName: "Home Drive",
        email: "owner@example.com",
        password: "super-secure-password",
      },
      status: 201,
      cookies: ["staaash_session=setup-token"],
    },
    {
      path: "/api/auth/sign-in",
      body: { email: "owner@example.com", password: "super-secure-password" },
      status: 200,
      cookies: ["staaash_session=sign-in-token", "staaash_theme=dark"],
    },
    {
      path: "/api/user/preferences",
      body: { theme: "light", timeZone: "UTC" },
      status: 200,
      cookies: ["staaash_theme=light"],
    },
  ])(
    "$path sets secure cookies only over HTTPS",
    async ({ path, body, status, cookies }) => {
      bootstrap.mockResolvedValue(makeAuthResult("setup-token"));
      signIn.mockResolvedValue(
        makeAuthResult("sign-in-token", completedPreferences),
      );
      getSession.mockResolvedValue(completedSession("system"));
      savePreferences.mockImplementation(async (_userId, saved) => ({
        ...completedPreferences,
        ...saved,
      }));
      const { app } = await import("@/server/http/app");

      const overHttp = await app.request(plain(path, body));
      const overHttps = await app.request(behindHttps(path, body));

      for (const response of [overHttp, overHttps]) {
        expect(response.status).toBe(status);
        for (const cookie of cookies)
          expect(response.headers.get("set-cookie")).toContain(cookie);
      }
      expect(overHttp.headers.get("set-cookie")).not.toContain("Secure");
      expect(overHttps.headers.get("set-cookie")).toContain("Secure");
    },
  );

  it("sets secure cleared session cookies behind forwarded HTTPS", async () => {
    revokeSession.mockResolvedValueOnce(undefined);
    const { app } = await import("@/server/http/app");

    const response = await app.request(
      behindHttps("/api/auth/sign-out", undefined, {
        cookie: "staaash_session=session-token",
      }),
    );

    expect(response.status).toBe(200);
    expect(revokeSession).toHaveBeenCalledWith("session-token");
    const setCookie = response.headers.get("set-cookie");
    expect(setCookie).toContain("staaash_session=");
    expect(setCookie).toContain("Max-Age=0");
    expect(setCookie).toContain("Secure");
  });
});
