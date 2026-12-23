import type { WebSocketLike } from "@hono/node-server";
import type { WSEvents } from "hono/ws";
import type { WebSocket } from "ws";

import { UPDATE_STATE_CHANGED_CHANNEL } from "@staaash/db/instance";
import { BACKGROUND_JOB_STATE_CHANGED_CHANNEL } from "@staaash/db/jobs";
import { listenForNotifications } from "@staaash/db/notifications";
import { getDb } from "@staaash/db/client";
import {
  currentStorageChangeCursor,
  STORAGE_CHANGES_CHANNEL,
} from "@staaash/db/storage-changes";

import {
  getAdminJobStateSnapshot,
  toJsonAdminJobStateSnapshot,
} from "@/server/admin/jobs";
import { getUpdateState } from "@/server/admin/updates";
import { getRequestSession } from "@/server/auth/guards";

// Under the 60 seconds a proxy such as Nginx waits on a quiet connection.
const HEARTBEAT_MS = 25_000;
const ACTIVE_STATE_CHECK_MS = 1000;
const SNAPSHOT_DEBOUNCE_MS = 50;
/** Sent when the session behind a socket ends, so the page stops reconnecting. */
const SIGNED_OUT_CLOSE = 4401;

type Send = (type: "update" | "state", data: unknown) => Promise<void>;

/**
 * Update news, and the job queue while the Jobs page asks for it. Each
 * skips a payload that has not changed since the last send.
 */
function ownerFeed(send: Send) {
  let wantsJobs = false;
  let lastState = "";
  let lastUpdate = "";
  let stateInFlight = false;
  let stateQueued = false;
  let stateTimer: ReturnType<typeof setTimeout> | null = null;
  let activeTimer: ReturnType<typeof setInterval> | null = null;

  const sendUpdate = async () => {
    const update = await getUpdateState();
    const payload = JSON.stringify(update);
    if (payload === lastUpdate) return;
    lastUpdate = payload;
    await send("update", update);
  };

  const stopActive = () => {
    if (activeTimer) clearInterval(activeTimer);
    activeTimer = null;
  };

  // Sends only the parts that changed, and stops quietly once jobs are off.
  // fallow-ignore-next-line complexity
  const sendState = async () => {
    if (!wantsJobs) return;
    if (stateInFlight) {
      stateQueued = true;
      return;
    }
    stateInFlight = true;
    stateQueued = false;
    try {
      const state = toJsonAdminJobStateSnapshot(
        await getAdminJobStateSnapshot(),
      );
      // While work is due or running, progress changes without a notify.
      const busy =
        state.summary.statusCounts.running > 0 ||
        state.summary.oldestDueQueuedAgeSeconds !== null;
      if (busy && !activeTimer && wantsJobs) {
        activeTimer = setInterval(scheduleState, ACTIVE_STATE_CHECK_MS);
      } else if (!busy) {
        stopActive();
      }
      const payload = JSON.stringify(state);
      if (payload === lastState || !wantsJobs) return;
      lastState = payload;
      await send("state", state);
    } finally {
      stateInFlight = false;
      if (stateQueued) scheduleState();
    }
  };

  function scheduleState() {
    if (!wantsJobs || stateTimer) return;
    stateTimer = setTimeout(() => {
      stateTimer = null;
      void sendState().catch(() => undefined);
    }, SNAPSHOT_DEBOUNCE_MS);
  }

  const refresh = () => {
    void sendUpdate().catch(() => undefined);
    scheduleState();
  };

  return {
    onNotification(channel: string) {
      if (channel === UPDATE_STATE_CHANGED_CHANNEL) {
        void sendUpdate().catch(() => undefined);
      } else if (channel === BACKGROUND_JOB_STATE_CHANGED_CHANNEL) {
        scheduleState();
      }
    },
    refresh,
    setJobs(on: boolean) {
      if (on === wantsJobs) return;
      wantsJobs = on;
      // The page asking again needs the current state, not only changes.
      lastState = "";
      if (on) scheduleState();
      else stopActive();
    },
    close() {
      wantsJobs = false;
      if (stateTimer) clearTimeout(stateTimer);
      stopActive();
    },
  };
}

/**
 * One socket per open page. Every user hears `changes` with the change log's
 * position, at once and after each change to their own files. It carries no
 * names: the page reloads what it shows, or reads /api/sync/changes. Only an owner's
 * socket carries `update`, and `state` while the Jobs page asks for it; that
 * is decided once, from the session that opened the socket.
 */
export function liveSocket({
  userId,
  owner,
  token,
}: {
  userId: string;
  owner: boolean;
  token: string | null;
}): WSEvents<WebSocketLike> {
  let closed = false;
  let unsubscribe: (() => void) | null = null;
  let heartbeat: ReturnType<typeof setInterval> | null = null;
  let feed: ReturnType<typeof ownerFeed> | null = null;

  const cleanup = () => {
    closed = true;
    if (heartbeat) clearInterval(heartbeat);
    unsubscribe?.();
    feed?.close();
  };

  return {
    onOpen(_event, ws) {
      // Signing out, or the session being revoked, ends a socket already open.
      const signedIn = async () => {
        if (closed) return false;
        // A failed lookup is not a sign-out: close so the page reconnects.
        const session = await getRequestSession(token).catch(() => undefined);
        if (session) return true;
        if (session === undefined) ws.close(1011, "Try again");
        else ws.close(SIGNED_OUT_CLOSE, "Signed out");
        cleanup();
        return false;
      };
      const send = async (type: string, data?: unknown) => {
        if (await signedIn()) ws.send(JSON.stringify({ type, data }));
      };
      if (owner) feed = ownerFeed(send);
      unsubscribe = listenForNotifications({
        onNotification: (channel, payload) => {
          if (channel !== STORAGE_CHANGES_CHANNEL) {
            feed?.onNotification(channel);
            return;
          }
          const message = JSON.parse(payload) as {
            ownerUserId: string;
            latestSeq: string;
          };
          if (message.ownerUserId === userId)
            void send("changes", message.latestSeq);
        },
        // Again after the database connection comes back: changes made while
        // it was down sent no notice, and the page compares positions.
        onListening: () => {
          feed?.refresh();
          void currentStorageChangeCursor(getDb())
            .then((latestSeq) => send("changes", String(latestSeq)))
            .catch(() => ws.close(1011, "Try again"));
        },
      });
      heartbeat = setInterval(() => {
        void signedIn().then((ok) => ok && (ws.raw as WebSocket).ping());
      }, HEARTBEAT_MS);
    },
    onMessage(event) {
      if (typeof event.data !== "string") return;
      try {
        const message = JSON.parse(event.data) as {
          type?: string;
          on?: unknown;
        };
        if (message.type === "jobs") feed?.setJobs(message.on === true);
      } catch {
        // Not ours; the page only sends JSON.
      }
    },
    onClose: cleanup,
    onError: cleanup,
  };
}
