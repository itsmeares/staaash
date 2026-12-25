import { afterEach, expect, it, vi } from "vite-plus/test";

import { signInWithBrowser, webSessionUrl } from "./auth";

const openExternal = vi.hoisted(() => vi.fn());
vi.mock("electron", () => ({ shell: { openExternal } }));

const localFetch = fetch;
afterEach(() => vi.unstubAllGlobals());

it("opens the authenticated drive directly instead of visiting the signed-out landing page", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn().mockResolvedValue(
      Response.json({
        url: "https://drive.example.test/auth/device-callback?code=once",
      }),
    ),
  );
  const url = new URL(
    await webSessionUrl("https://drive.example.test", "device-token"),
  );
  expect(url.pathname).toBe("/auth/device-callback");
  expect(url.searchParams.get("code")).toBe("once");
  expect(url.searchParams.get("next")).toBe("/files");
});

it("keeps the account of the newest sign-in when an older one answers late", async () => {
  openExternal.mockImplementation(async (address: string) => {
    const callback = new URL(
      new URL(address).searchParams.get("redirect_uri")!,
    );
    callback.searchParams.set("code", "test-code");
    await localFetch(callback);
  });
  const answer = (email: string) =>
    Response.json({
      token: "test-device-token",
      session: { user: { email, avatarUrl: null } },
    });
  let answerOlder: (response: Response) => void = () => {};
  const fetchToken = vi
    .fn()
    .mockReturnValueOnce(
      new Promise<Response>((resolve) => {
        answerOlder = resolve;
      }),
    )
    .mockResolvedValue(answer("newer@example.test"));
  vi.stubGlobal("fetch", fetchToken);
  const signIn = () =>
    signInWithBrowser("https://drive.example.test", "Test computer");

  const older = signIn();
  await vi.waitFor(() => expect(fetchToken).toHaveBeenCalledOnce());
  await expect(signIn()).resolves.toMatchObject({
    email: "newer@example.test",
  });
  answerOlder(answer("older@example.test"));
  await expect(older).rejects.toThrow("A newer sign-in replaced this.");
});

it.each([null, "data:image/jpeg;base64,photo"])(
  "keeps the account photo returned by device sign-in: %s",
  async (avatarUrl) => {
    openExternal.mockImplementation(async (address: string) => {
      const callback = new URL(
        new URL(address).searchParams.get("redirect_uri")!,
      );
      callback.searchParams.set("code", "test-code");
      await localFetch(callback);
    });
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        Response.json({
          token: "test-device-token",
          session: { user: { email: "owner@example.test", avatarUrl } },
        }),
      ),
    );
    await expect(
      signInWithBrowser("https://drive.example.test", "Test computer"),
    ).resolves.toEqual({
      token: "test-device-token",
      email: "owner@example.test",
      avatarUrl,
    });
  },
);
