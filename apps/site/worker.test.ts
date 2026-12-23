import { afterEach, expect, it, vi } from "vite-plus/test";

import worker from "./worker";

const release = "https://github.com/itsmeares/staaash/releases/latest";
const env = {
  ASSETS: { fetch: async () => new Response("page", { status: 404 }) },
};
const get = (path: string) =>
  worker.fetch(new Request(`https://staaash.org${path}`), env);

afterEach(() => vi.unstubAllGlobals());

it("sends a download to the newest file for that system", async () => {
  const lists: Record<string, string> = {
    "latest.yml": "- url: App-9.1.0-win-arm64.exe\n- url: App-9.1.0-x64.exe",
    "latest-mac.yml": "- url: App-9.1.0.zip\n- url: App-9.1.0.dmg",
    "latest-linux.yml": "- url: App-9.1.0.deb\n- url: App-9.1.0.AppImage",
  };
  vi.stubGlobal("fetch", async (url: string) => {
    const list = lists[url.replace(`${release}/download/`, "")];
    return new Response(list, { status: list ? 200 : 404 });
  });

  for (const [system, file] of [
    ["windows", "App-9.1.0-x64.exe"],
    ["macos", "App-9.1.0.dmg"],
    ["linux", "App-9.1.0.AppImage"],
  ]) {
    const response = await get(`/download/${system}`);
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe(
      `${release}/download/${file}`,
    );
  }
});

it("sends a download to the release page when GitHub does not answer", async () => {
  vi.stubGlobal("fetch", async () => {
    throw new Error("offline");
  });
  const response = await get("/download/windows");
  expect(response.headers.get("Location")).toBe(release);
});

it("sends a download to the release page when the answer breaks off", async () => {
  const body = new ReadableStream({
    start: (stream) => stream.error(new Error("cut off")),
  });
  vi.stubGlobal("fetch", async () => new Response(body));
  const response = await get("/download/windows");
  expect(response.headers.get("Location")).toBe(release);
});

it("treats an unknown download like any other missing page", async () => {
  expect((await get("/download/nope")).status).toBe(404);
  expect((await get("/download/toString")).status).toBe(404);
});
