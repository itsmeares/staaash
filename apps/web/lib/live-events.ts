import { useSyncExternalStore } from "react";

import { isDemo } from "@/lib/demo";
import type { UpdateState } from "@/lib/update-status";

type Events = {
  /** Your files changed somewhere; reload what the page shows. Carries the
   * change log position before these changes. */
  changes: string;
  update: UpdateState;
  // The Jobs page's snapshot; its shape is owned by the jobs view.
  state: unknown;
};

type Listener<K extends keyof Events> = (data: Events[K]) => void;

/** "off": the socket never opened in several tries, so pages update on reload. */
type LiveStatus = "connecting" | "connected" | "off";

// The server closes with this when the session ends; retrying would not help.
const SIGNED_OUT_CLOSE = 4401;
const FAILED_TRIES_BEFORE_OFF = 3;
const MAX_RETRY_MS = 30_000;

const listeners = {
  changes: new Set<Listener<"changes">>(),
  update: new Set<Listener<"update">>(),
  state: new Set<Listener<"state">>(),
};
const statusListeners = new Set<() => void>();
let status: LiveStatus = "connecting";
let socket: WebSocket | null = null;
let retry: ReturnType<typeof setTimeout> | null = null;
let failedTries = 0;
let wasOpen = false;
let jobsSent = false;
/** The change log position the server last named, for /api/sync/changes. */
let cursor: string | null = null;

const setStatus = (next: LiveStatus) => {
  if (next === status) return;
  status = next;
  for (const listener of statusListeners) listener();
};

const emit = <K extends keyof Events>(event: K, data: Events[K]) => {
  for (const listener of listeners[event]) (listener as Listener<K>)(data);
};

const wanted = () =>
  !isDemo &&
  listeners.changes.size + listeners.update.size + listeners.state.size > 0;

/** The server sends job state only while a Jobs page is open. */
const sendJobs = () => {
  const on = listeners.state.size > 0;
  if (socket?.readyState !== WebSocket.OPEN || on === jobsSent) return;
  jobsSent = on;
  socket.send(JSON.stringify({ type: "jobs", on }));
};

const scheduleRetry = () => {
  const delay = Math.min(
    MAX_RETRY_MS,
    1000 * 2 ** Math.max(0, failedTries - 1),
  );
  retry = setTimeout(() => {
    retry = null;
    sync();
  }, delay);
};

function open() {
  const url = new URL("/api/live", location.href);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  const next = new WebSocket(url);
  socket = next;
  jobsSent = false;
  next.onopen = () => {
    failedTries = 0;
    setStatus("connected");
    sendJobs();
    wasOpen = true;
  };
  next.onmessage = (message) => {
    const { type, data } = JSON.parse(message.data as string) as {
      type: keyof Events;
      data: never;
    };
    if (type !== "changes") {
      if (type in listeners) emit(type, data);
      return;
    }
    // The first position only sets the start. After a reconnect, a new one
    // means changes were made while the socket was down.
    const known = cursor;
    cursor = data;
    if (known !== null && known !== cursor) emit("changes", known);
  };
  next.onclose = (event) => {
    if (socket !== next) return;
    socket = null;
    if (event.code === SIGNED_OUT_CLOSE || !wanted()) return;
    // A socket that opened and dropped is a restart or a network blip; one
    // that never opens is usually a proxy that does not pass WebSockets.
    if (status !== "connected") failedTries++;
    else failedTries = 1;
    setStatus(
      failedTries >= FAILED_TRIES_BEFORE_OFF && !wasOpen ? "off" : "connecting",
    );
    scheduleRetry();
  };
}

// Opens, keeps or closes the one socket as listeners come and go.
function sync() {
  if (!wanted()) {
    if (retry) clearTimeout(retry);
    retry = null;
    const closing = socket;
    socket = null;
    closing?.close();
    return;
  }
  if (socket) return sendJobs();
  if (!retry) open();
}

if (typeof document !== "undefined") {
  // A laptop waking up should not wait out the retry delay.
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState !== "visible" || !retry) return;
    clearTimeout(retry);
    retry = null;
    sync();
  });
}

export const liveCursor = () => cursor;

export function subscribeLive<K extends keyof Events>(
  event: K,
  listener: Listener<K>,
) {
  (listeners[event] as Set<Listener<K>>).add(listener);
  sync();
  return () => {
    (listeners[event] as Set<Listener<K>>).delete(listener);
    sync();
  };
}

const subscribeStatus = (listener: () => void) => {
  statusListeners.add(listener);
  return () => statusListeners.delete(listener);
};

/** Null in the demo, which has no server to connect to. */
export const useLiveStatus = () =>
  useSyncExternalStore(
    subscribeStatus,
    () => (isDemo ? null : status),
    () => null,
  );
