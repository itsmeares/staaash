import { EventEmitter } from "node:events";
import type { Plugin } from "vite-plus";
import { getRequestListener } from "@hono/node-server";
import { Hono } from "hono";
import { handlesRequest } from "./requests";

export function uiPreview(): Plugin {
  return {
    name: "staaash-ui-preview",
    apply: "serve",
    async configureServer(server) {
      const { createNodePreviewApp } = (await server.ssrLoadModule(
        "/dev/ui/node.ts",
      )) as typeof import("./node");
      const preview = createNodePreviewApp();
      // The real editor files when `pnpm office:prepare` built them. Outside
      // the sample drive: the locked editor frame sends no cookie.
      const { mountOfficeEditor } = (await server.ssrLoadModule(
        "/server/office-editor.ts",
      )) as typeof import("../../server/office-editor");
      const editor = new Hono();
      mountOfficeEditor(editor);
      const editorListener = getRequestListener(editor.fetch);
      // Only the page's live socket: Vite's own reload socket shares the server.
      const upgrades = new EventEmitter();
      server.httpServer?.on("upgrade", (request, socket, head) => {
        if (request.url?.startsWith("/api/live"))
          upgrades.emit("upgrade", request, socket, head);
      });
      preview.live.injectWebSocket(upgrades as never);
      const listener = getRequestListener(preview.app.fetch);
      server.middlewares.use((request, response, next) => {
        const path = new URL(request.url ?? "/", "http://preview.invalid")
          .pathname;
        if (path.startsWith("/office-editor/")) {
          void editorListener(request, response);
        } else if (path === "/__ui") {
          request.url = "/dev/ui/index.html";
          next();
        } else if (handlesRequest(path, request.method ?? "GET")) {
          void listener(request, response);
        } else next();
      });
    },
  };
}
