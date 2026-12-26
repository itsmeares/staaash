import { afterEach, describe, expect, it, vi } from "vite-plus/test";

const loadAccessCookieModule = async ({
  nodeEnv = "test",
  secureCookies,
}: {
  nodeEnv?: "development" | "test" | "production";
  secureCookies?: boolean;
} = {}) => {
  vi.resetModules();
  vi.doMock("@/lib/env", () => ({
    env: {
      NODE_ENV: nodeEnv,
      SECURE_COOKIES: secureCookies,
    },
  }));

  return import("@/server/sharing/access-cookie");
};

const requestContext = (url: string, headers?: HeadersInit) => ({
  url,
  headers: new Headers(headers),
});

describe("share access cookies", () => {
  afterEach(() => {
    vi.doUnmock("@/lib/env");
  });

  it("verifies cookies against the current password", async () => {
    const {
      buildShareAccessCookie,
      buildShareAccessFingerprint,
      verifyShareAccessCookie,
    } = await loadAccessCookieModule();
    const cookie = buildShareAccessCookie(
      {
        accessFingerprint: buildShareAccessFingerprint({
          shareId: "share-1",
          tokenLookupKey: "lookup-1",
          passwordHash: "hash:v1",
        }),
        token: "lookup-1.signature",
      },
      requestContext("http://localhost:2113/"),
    );

    expect(
      verifyShareAccessCookie({
        cookieValue: cookie.value,
        shareId: "share-1",
        tokenLookupKey: "lookup-1",
        passwordHash: "hash:v1",
      }),
    ).toBe(true);
    expect(
      verifyShareAccessCookie({
        cookieValue: cookie.value,
        shareId: "share-1",
        tokenLookupKey: "lookup-1",
        passwordHash: "hash:v2",
      }),
    ).toBe(false);
  });
});
