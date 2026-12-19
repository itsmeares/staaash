import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { gzipSync } from "node:zlib";

import { Hono } from "hono";
import { describe, expect, it } from "vite-plus/test";

import { app as driveApp } from "@/server/http/app";
import { mountOfficeEditor } from "./office-editor";

const editor = () => {
  const dir = mkdtempSync(path.join(tmpdir(), "office-editor-"));
  const write = (file: string, content: string | Buffer) => {
    mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    writeFileSync(path.join(dir, file), content);
  };
  write("BUILD", "b1");
  write("web-apps/main/index.html", "<head></head>");
  write("sdkjs/word/sdk-all.js", "var a=1;");
  write("web-apps/img/logo.svg", "<svg xmlns='http://www.w3.org/2000/svg'/>");
  write("sdkjs/word/sdk-all.js.gz", gzipSync("var a=1;"));
  write("sdkjs/common/wasm/x2t/x2t.wasm.br", gzipSync("wasm"));
  const app = new Hono();
  expect(mountOfficeEditor(app, dir)).toBe(true);
  const get = (url: string, headers: Record<string, string> = {}) =>
    app.request(`http://drive.test${url}`, {
      headers: { host: "drive.test", ...headers },
    });
  return { get };
};

describe("office editor files", () => {
  it("sends the current build's path, which never changes", async () => {
    const { get } = editor();

    const moved = await get(
      "/office-editor/current/web-apps/main/index.html?x=1",
    );
    expect(moved.status).toBe(302);
    expect(moved.headers.get("location")).toBe(
      "/office-editor/b1/web-apps/main/index.html?x=1",
    );

    const script = await get("/office-editor/b1/sdkjs/word/sdk-all.js", {
      "accept-encoding": "gzip",
    });
    expect(script.status).toBe(200);
    expect(script.headers.get("content-encoding")).toBe("gzip");
    expect(script.headers.get("cache-control")).toContain("immutable");
  });

  it("locks editor pages to this build's files", async () => {
    const { get } = editor();

    const page = await get("/office-editor/b1/web-apps/main/index.html");
    const policy = page.headers.get("content-security-policy") ?? "";
    expect(policy).toMatch(
      /^sandbox allow-scripts allow-modals allow-downloads;/,
    );
    expect(policy).not.toContain("allow-same-origin");
    expect(policy).toContain(
      "default-src http://drive.test/office-editor/b1/ ",
    );
    expect(page.headers.get("cache-control")).toBe("no-cache");
  });

  it("locks every editor file a browser could open as a page", async () => {
    const { get } = editor();

    for (const url of [
      "/office-editor/b1/web-apps/main/",
      "/office-editor/b1/web-apps/img/logo.svg",
    ]) {
      const response = await get(url);
      expect(response.status, url).toBe(200);
      expect(response.headers.get("content-security-policy"), url).toMatch(
        /^sandbox allow-scripts allow-modals allow-downloads;/,
      );
    }
    expect(
      (await get("/office-editor/b1/web-apps/main/")).headers.get(
        "cache-control",
      ),
    ).toBe("no-cache");
  });

  it("sends the converter as gzip", async () => {
    const { get } = editor();

    const wasm = await get(
      "/office-editor/b1/sdkjs/common/wasm/x2t/x2t.wasm.br",
    );
    expect(wasm.headers.get("content-type")).toBe("application/wasm");
    expect(wasm.headers.get("content-encoding")).toBe("gzip");
  });

  it("serves nothing for an old build or outside the editor files", async () => {
    const { get } = editor();

    expect((await get("/office-editor/b0/sdkjs/word/sdk-all.js")).status).toBe(
      404,
    );
    expect((await get("/office-editor/b1/../BUILD")).status).toBe(404);
    expect((await get("/office-editor/b1/missing.js")).status).toBe(404);
  });

  it("mounts nothing when the editor was not built", () => {
    const empty = mkdtempSync(path.join(tmpdir(), "office-editor-"));
    expect(mountOfficeEditor(new Hono(), empty)).toBe(false);
  });
});

// Editor pages have the origin "null". Their cookies are not sent, and a write
// that claims that origin is refused like any other site's.
it("refuses a write from a sandboxed editor page", async () => {
  const response = await driveApp.request(
    "http://localhost:3000/api/files/files/file-1/content?ifRevision=0",
    {
      method: "POST",
      headers: { host: "localhost:3000", origin: "null" },
      body: "edited",
    },
  );
  expect(response.status).toBe(403);
  await expect(response.json()).resolves.toMatchObject({
    code: "CROSS_ORIGIN",
  });
});
