import type { NodeWebSocket } from "@hono/node-ws";

import {
  httpError,
  isOwnerSession,
  isSameOrigin,
  requireUser,
  router,
  sessionToken,
} from "@/server/http/core";
import { liveSocket } from "@/server/live";

/** The web page's live socket. Devices use /api/sync/events instead. */
export const liveRoutes = (
  upgradeWebSocket: NodeWebSocket["upgradeWebSocket"],
) =>
  router().get(
    "/api/live",
    requireUser,
    async (c, next) => {
      const { deviceName, key } = c.var.session;
      if (deviceName || key) {
        throw httpError(403, "BROWSER_REQUIRED", "Only a browser can do this.");
      }
      // A socket opens with a GET, which the app-wide origin check lets through.
      if (!isSameOrigin(c.req.raw)) {
        throw httpError(
          403,
          "CROSS_ORIGIN",
          "Cross-origin requests are not allowed.",
        );
      }
      await next();
    },
    upgradeWebSocket((c) =>
      liveSocket({
        userId: c.var.session.user.id,
        owner: isOwnerSession(c.var.session),
        token: sessionToken(c),
      }),
    ),
  );
