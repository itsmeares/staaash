import { afterEach, expect, it, vi } from "vite-plus/test";

import worker from "./worker";

const releases = "https://github.com/itsmeares/staaash/releases";
const release = `${releases}/latest`;
const env = {
  ASSETS: { fetch: async () => new Response("page", { status: 404 }) },
};
const get = (path: string) =>
  worker.fetch(new Request(`https://staaash.org${path}`), env);

afterEach(() => vi.unstubAllGlobals());

it("sends a download to the newest file for that system", async () => {
  const lists: Record<string, string> = {
    "latest.yml":
      "version: 9.1.0\n- url: App-9.1.0-win-arm64.exe\n- url: App-9.1.0-x64.exe",
    "latest-mac.yml":
      "version: 9.1.0\n- url: App-9.1.0.zip\n- url: App-9.1.0.dmg",
    "latest-linux.yml":
      "version: 9.1.0\n- url: App-9.1.0.deb\n- url: App-9.1.0.AppImage",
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
      `${releases}/download/v9.1.0/${file}`,
    );
  }
});

it("sends a download to the file known at build time when GitHub is busy", async () => {
  vi.stubGlobal("fetch", async () => new Response("", { status: 429 }));
  const windows = `${releases}/download/v9.0.0/App-9.0.0-x64.exe`;
  const built = {
    ASSETS: {
      fetch: async (request: Request) =>
        new URL(request.url).pathname === "/downloads.json"
          ? Response.json({ windows, macos: null })
          : new Response("page", { status: 404 }),
    },
  };
  const location = async (system: string) =>
    (
      await worker.fetch(
        new Request(`https://staaash.org/download/${system}`),
        built,
      )
    ).headers.get("Location");
  expect(await location("windows")).toBe(windows);
  expect(await location("macos")).toBe(release);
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
