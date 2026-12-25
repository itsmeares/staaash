import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";

import { serve } from "@hono/node-server";
import { serveStatic } from "@hono/node-server/serve-static";
import type { Handler } from "hono";
import { getCookie } from "hono/cookie";
import { WebSocketServer } from "ws";

import { fillDatabaseUrl } from "@staaash/db/database-url";

import { env } from "@/lib/env";
import { app } from "@/server/http/app";
import { pageContentSecurityPolicy } from "@/server/http/page-policy";
import { mountOfficeEditor } from "@/server/office-editor";
import { getShareBaseUrl } from "@/server/request";
import { SHARE_ACCESS_COOKIE_NAME } from "@/server/sharing/access-cookie";
import { getSharePageMetadata, toMetaTags } from "@/server/sharing/metadata";
import { startup } from "@/server/startup";

fillDatabaseUrl(process.env);

// The built app sits next to this file in production. In development Vite
// serves it and forwards API calls here.
const clientDir =
  process.env.STAAASH_CLIENT_DIR ??
  path.resolve(import.meta.dirname, "../client");
const serveClient =
  process.env.NODE_ENV === "production" &&
  existsSync(path.join(clientDir, "index.html"));

const withClient = async () => {
  const indexHtml = await readFile(path.join(clientDir, "index.html"), "utf8");
  const pagePolicy = pageContentSecurityPolicy(indexHtml);

  // Every app and share page, "/" included, which serveStatic answers itself.
  app.use(async (c, next) => {
    await next();
    if (c.res.headers.get("content-type")?.startsWith("text/html")) {
      c.header("content-security-policy", pagePolicy);
    }
  });
  app.use(
    "/assets/*",
    serveStatic({
      root: clientDir,
      precompressed: true,
      onFound: (_path, c) => {
        // File names carry a content hash, so they never change.
        c.header("cache-control", "public, max-age=31536000, immutable");
      },
    }),
  );
  // A missing asset must not fall through to the app page as HTML.
  app.get("/assets/*", (c) => c.notFound());
  app.use(
    "*",
    serveStatic({
      root: clientDir,
      onFound: (_path, c) => c.header("cache-control", "no-cache"),
    }),
  );

  // Only when the browser lost the worker that takes these files. The page
  // sets it up again.
  app.post("/from-phone", (c) => {
    const error = "The files didn't arrive. Share them again.";
    return c.redirect(`/files?${new URLSearchParams({ error })}`, 303);
  });

  // A link preview shows the shared item, so share pages carry its tags. A
  // visitor who adds one to the home screen wants that page, not the drive.
  const sharePage =
    (kind?: "folder" | "file"): Handler =>
    async (c) => {
      const token = c.req.param("token")!;
      const id = c.req.param("id");
      const metadata = await getSharePageMetadata({
        token,
        signal: c.req.raw.signal,
        baseUrl: getShareBaseUrl(c.req.raw.headers),
        folderId: kind === "folder" ? id : undefined,
        fileId: kind === "file" ? id : undefined,
        shareAccessCookieValue: getCookie(c, SHARE_ACCESS_COOKIE_NAME) ?? null,
      });
      c.header("cache-control", "no-cache");
      return c.html(
        indexHtml
          .replace(/<title>.*?<\/title>\s*/, "")
          .replace(/<meta\s+name="description"[^>]*>\s*/, "")
          .replace(/<link\s+rel="manifest"[^>]*>\s*/, "")
          // A function, because "$$" in a file name is a command in a string.
          .replace("<!--share-meta-->", () => toMetaTags(metadata)),
      );
    };
  // Separate routes: one pattern with two optional parts lost the item id
  // once the API routes were registered.
  app.get("/s/:token", sharePage());
  app.get("/s/:token/f/:id", sharePage("folder"));
  app.get("/s/:token/files/:id", sharePage("file"));

  // Every other page is the app, which routes in the browser.
  app.get("*", (c) => {
    if (c.req.path.startsWith("/api/")) return c.notFound();
    c.header("cache-control", "no-cache");
    return c.html(indexHtml);
  });
};

// A failed startup check, such as storage usage that does not add up, keeps
// the server up but answers every request with 500 until an operator fixes it.
const failed = await startup().then(
  () => false,
  (error: unknown) => {
    console.error("[startup] Staaash cannot serve requests.", error);
    return true;
  },
);
if (!failed) mountOfficeEditor(app);
if (serveClient && !failed) await withClient();

const port = Number(process.env.PORT ?? (serveClient ? 2113 : 3001));
const hostname = process.env.HOST ?? (serveClient ? "0.0.0.0" : "127.0.0.1");
const fetch = failed
  ? () =>
      Response.json(
        {
          error: "Staaash failed its startup checks. See the server log.",
          code: "STARTUP_FAILED",
        },
        { status: 500 },
      )
  : app.fetch;
const websocket = { server: new WebSocketServer({ noServer: true }) };
const server = serve({ fetch, port, hostname, websocket }, () => {
  console.log(`Staaash is listening on http://${hostname}:${port}`);
  if (env.oidc) {
    console.log(
      `Single sign-on with ${env.oidc.issuer}. Callback URL to register: ${env.oidc.callbackUrl}`,
    );
  }
});

// Started as the container's first process, Node ignores SIGTERM unless it
// has a handler, so Docker would wait 10 s and then kill it. Requests still
// open after a short grace end as a crash would, which storage survives.
process.once("SIGTERM", () => {
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 5_000).unref();
});
