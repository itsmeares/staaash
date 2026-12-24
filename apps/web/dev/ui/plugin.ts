import { randomUUID } from "node:crypto";
import path from "node:path";
import {
  createServer,
  type Plugin,
  type PreviewServer,
  type ViteDevServer,
} from "vite-plus";
import { getRequestListener } from "@hono/node-server";
import { Hono } from "hono";
import { handlesRequest } from "./requests";

async function answerRequests(
  server: ViteDevServer | PreviewServer,
  loader: ViteDevServer,
) {
  const { createNodePreviewApp } = (await loader.ssrLoadModule(
    "/dev/ui/node.ts",
  )) as typeof import("./node");
  const preview = createNodePreviewApp();
  // The real editor files when `pnpm office:prepare` built them. Outside
  // the sample drive: the locked editor frame sends no cookie.
  const { mountOfficeEditor } = (await loader.ssrLoadModule(
    "/server/office-editor.ts",
  )) as typeof import("../../server/office-editor");
  const editor = new Hono();
  mountOfficeEditor(editor);
  const editorListener = getRequestListener(editor.fetch);
  // Only the page's live socket: Vite's own reload socket shares the server.
  server.httpServer?.on("upgrade", (request, socket, head) => {
    if (request.url?.startsWith("/api/live"))
      preview.server.emit("upgrade", request, socket, head);
  });
  const listener = getRequestListener(preview.app.fetch);
  server.middlewares.use((request, response, next) => {
    const { pathname } = new URL(request.url ?? "/", "http://preview.invalid");
    if (pathname.startsWith("/office-editor/")) {
      void editorListener(request, response);
    } else if (
      pathname !== "/__ui" &&
      handlesRequest(pathname, request.method ?? "GET")
    ) {
      void listener(request, response);
    } else {
      // A new browser gets its drive's id with the page. The page's first
      // requests go out together, and each would open a drive of its own.
      if (
        request.headers.accept?.includes("text/html") &&
        !request.headers.cookie?.includes("staaash_ui_session=")
      )
        response.setHeader(
          "Set-Cookie",
          `staaash_ui_session=${randomUUID()}; Path=/; HttpOnly; SameSite=Lax`,
        );
      if (pathname === "/__ui") request.url = "/dev/ui/index.html";
      next();
    }
  });
}

export function uiPreview(cacheDir: string): Plugin {
  return {
    name: "staaash-ui-preview",
    config(_, { command }) {
      if (command === "build" && !process.env.STAAASH_UI_TEST_PORT)
        throw new Error(
          "UI preview mode is for development and its tests. Use the normal build for releases.",
        );
      return {
        build: {
          outDir: path.join(cacheDir, "dist"),
          rolldownOptions: { input: ["index.html", "dev/ui/index.html"] },
        },
      };
    },
    configureServer: (server) => answerRequests(server, server),
    // The browser tests open a built app. Its server cannot load TypeScript,
    // so one without a page or a port does that for the sample API.
    async configurePreviewServer(server) {
      const loader = await createServer({
        configFile: false,
        root: server.config.root,
        appType: "custom",
        resolve: { alias: { "@": path.resolve(server.config.root) } },
        server: { middlewareMode: true, ws: false, watch: null },
        optimizeDeps: { noDiscovery: true },
      });
      await answerRequests(server, loader);
    },
  };
}
