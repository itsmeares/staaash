import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

import { serveStatic } from "@hono/node-server/serve-static";
import type { Context, Env, Hono } from "hono";

import { env } from "@/lib/env";
import { getBaseUrl } from "@/server/request";

const PREFIX = "/office-editor/";

/**
 * Editor pages run sandboxed with no origin of their own, so they can't read
 * the drive, its cookies or its API. They may load only this build's files.
 */
const lockPolicy = (c: Context, root: string) => {
  const origins = new Set([new URL(getBaseUrl(c.req.raw.headers)).origin]);
  if (env.STAAASH_PUBLIC_URL)
    origins.add(new URL(env.STAAASH_PUBLIC_URL).origin);
  const files = [...origins].map((origin) => `${origin}${root}`).join(" ");
  return [
    "sandbox allow-scripts allow-modals allow-downloads",
    `default-src ${files} data: blob: 'unsafe-inline' 'unsafe-eval' 'wasm-unsafe-eval'`,
    "form-action 'none'",
    `frame-src ${files} data: blob:`,
  ].join("; ");
};

/**
 * Serves the browser office editor that `scripts/office-editor/prepare.mjs`
 * built into `dir`. Without it, office files open as before.
 */
export const mountOfficeEditor = <E extends Env>(
  app: Hono<E>,
  dir = process.env.STAAASH_OFFICE_EDITOR_DIR ??
    path.resolve(import.meta.dirname, "../office-editor"),
) => {
  const stamp = path.join(dir, "BUILD");
  if (!existsSync(stamp)) return false;
  const root = `${PREFIX}${readFileSync(stamp, "utf8").trim()}/`;
  const current = `${PREFIX}current/`;

  // Pages link to the current build; its files then load from their own path.
  app.get(`${current}*`, (c) => {
    const url = new URL(c.req.url);
    c.header("cache-control", "no-store");
    return c.redirect(
      `${root}${url.pathname.slice(current.length)}${url.search}`,
      302,
    );
  });
  app.use(`${root}*`, async (c, next) => {
    await next();
    if (!c.res.ok) return;
    const headers = c.res.headers;
    // Fonts load from the sandboxed pages, which count as another origin.
    headers.set("access-control-allow-origin", "*");
    headers.set("x-content-type-options", "nosniff");
    headers.set("cache-control", "public, max-age=31536000, immutable");
    // By type, not path: a folder path serves its index.html, and an SVG
    // opened on its own runs its scripts too. A script file opened on its
    // own is only text, and it runs inside the locked pages.
    const type = headers.get("content-type") ?? "";
    if (!type.includes("javascript"))
      headers.set("content-security-policy", lockPolicy(c, root));
    if (type.startsWith("text/html")) headers.set("cache-control", "no-cache");
    // The build stores the converter as gzip under its original name.
    if (c.req.path.endsWith("/x2t.wasm.br")) {
      headers.set("content-type", "application/wasm");
      headers.set("content-encoding", "gzip");
    }
  });
  app.use(
    `${root}*`,
    serveStatic({
      root: dir,
      precompressed: true,
      rewriteRequestPath: (requestPath) => requestPath.slice(root.length - 1),
    }),
  );
  app.get(`${PREFIX}*`, (c) => c.notFound());
  return true;
};
