import { readdirSync, readFileSync, statSync } from "node:fs";
import { createAdaptorServer, upgradeWebSocket } from "@hono/node-server";
import { getCookie, setCookie } from "hono/cookie";
import type { WSContext } from "hono/ws";
import { WebSocketServer } from "ws";
import { updateView } from "./admin";
import { createPreviewApp, seedState } from "./app";
import type { Assets } from "./media";
import { requireUser, type State } from "./state";
import { announcesChange } from "./live-changes";

const dir = new URL("./assets/", import.meta.url);
const files = new Map(
  readdirSync(dir, { recursive: true, encoding: "utf8" })
    .map((name) => name.replaceAll("\\", "/"))
    .filter((name) => statSync(new URL(name, dir)).isFile())
    .map((name) => [name, Uint8Array.from(readFileSync(new URL(name, dir)))]),
);
const assets: Assets = {
  size: (name) => files.get(name)?.byteLength ?? 0,
  bytes: async (name) => files.get(name)!,
};

/**
 * The dev preview: one sample drive per browser cookie, kept in memory. Its
 * live socket tells the drive's open pages after any change, so a second tab
 * shows it; the sample drive keeps no change log, so open files never say
 * changed.
 */
export function createNodePreviewApp() {
  const sessions = new Map<string, { state: State; lastSeen: number }>();
  const live = new WeakMap<State, { seq: number; sockets: Set<WSContext> }>();
  // Its open pages connect again, to the drive their next request gets.
  const drop = (id: string) => {
    for (const socket of live.get(sessions.get(id)!.state)!.sockets)
      socket.close();
    sessions.delete(id);
  };
  const { app } = createPreviewApp(async (c, next) => {
    for (const [id, session] of sessions)
      if (Date.now() - session.lastSeen > 2 * 60 * 60 * 1000) drop(id);
    let id = getCookie(c, "staaash_ui_session");
    if (!id || !sessions.has(id)) {
      if (sessions.size >= 16) drop(sessions.keys().next().value!);
      // A known browser keeps its id, so all its pages meet in one new drive.
      id ||= crypto.randomUUID();
      const state = seedState(assets);
      live.set(state, { seq: 0, sockets: new Set() });
      sessions.set(id, { state, lastSeen: Date.now() });
      setCookie(c, "staaash_ui_session", id, {
        httpOnly: true,
        sameSite: "Lax",
        path: "/",
      });
    }
    const session = sessions.get(id)!;
    session.lastSeen = Date.now();
    // Back in last, so a full map drops the drive nobody has used the longest.
    sessions.delete(id);
    sessions.set(id, session);
    c.set("state", session.state);
    c.set("assets", assets);
    c.set("site", new URL(c.req.url).origin);
    await next();
    if (announcesChange(c.req.method, c.req.path, c.res.ok)) {
      const drive = live.get(session.state)!;
      drive.seq++;
      for (const socket of drive.sockets)
        socket.send(
          JSON.stringify({ type: "changes", data: String(drive.seq) }),
        );
    }
  });
  app.get(
    "/api/live",
    upgradeWebSocket((c) => {
      const owner = requireUser(c.var.state).role === "owner";
      const update = owner ? updateView(c.var.state) : null;
      const { seq, sockets } = live.get(c.var.state)!;
      return {
        onOpen(_event, ws) {
          sockets.add(ws);
          ws.send(JSON.stringify({ type: "changes", data: String(seq) }));
          if (update) ws.send(JSON.stringify({ type: "update", data: update }));
        },
        onClose(_event, ws) {
          sockets.delete(ws);
        },
      };
    }),
  );
  app.get("/api/sync/changes", (c) =>
    c.json({
      changes: [],
      cursor: String(live.get(c.var.state)!.seq),
      hasMore: false,
    }),
  );
  // Never listens: Vite's server hands it the page's live socket.
  const server = createAdaptorServer({
    fetch: app.fetch,
    websocket: { server: new WebSocketServer({ noServer: true }) },
  });
  return { app, server };
}
