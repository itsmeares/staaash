import { Client } from "pg";

import { FILE_TEXT_CHANGED_CHANNEL } from "./file-text";
import { UPDATE_STATE_CHANGED_CHANNEL } from "./instance";
import { BACKGROUND_JOB_STATE_CHANGED_CHANNEL } from "./jobs";
import { STORAGE_CHANGES_CHANNEL } from "./storage-changes";
import { STORAGE_MUTATION_READY_CHANNEL } from "./storage-mutations";

const CHANNELS = [
  BACKGROUND_JOB_STATE_CHANGED_CHANNEL,
  UPDATE_STATE_CHANGED_CHANNEL,
  STORAGE_CHANGES_CHANNEL,
  FILE_TEXT_CHANGED_CHANNEL,
  STORAGE_MUTATION_READY_CHANNEL,
];
// A PostgreSQL restart refuses connections for a second or two; a waiting
// worker or open stream should hear again as soon as it is back.
const RETRY_MS = 1_000;

export type NotificationSubscriber = {
  onNotification: (channel: string, payload: string) => void;
  /**
   * Runs when notices start reaching the subscriber: at once if the connection
   * is up, otherwise when it is, and again after each reconnect. Notices sent
   * before it were missed, so this is the moment to read current state.
   */
  onListening?: () => void;
};

// One LISTEN connection per process, shared by every subscriber. Kept on
// globalThis so dev reloads do not leak connections.
const live = ((
  globalThis as {
    __staaashNotifications?: {
      client: Client | null;
      connecting: boolean;
      retry: ReturnType<typeof setTimeout> | null;
      outage: boolean;
      subscribers: Set<NotificationSubscriber>;
      waiting: Set<NotificationSubscriber>;
    };
  }
).__staaashNotifications ??= {
  client: null,
  connecting: false,
  retry: null,
  outage: false,
  subscribers: new Set(),
  waiting: new Set(),
});

const message = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

const end = (client: Client) => void client.end().catch(() => undefined);

const retrySoon = () => {
  if (live.retry || live.subscribers.size === 0) return;
  live.retry = setTimeout(() => {
    live.retry = null;
    connect();
  }, RETRY_MS);
  live.retry.unref();
};

const drop = (client: Client, error?: Error) => {
  if (live.client !== client) return;
  live.client = null;
  end(client);
  console.warn("[db] Database notifications lost; reconnecting.", {
    error: error ? message(error) : "connection ended",
  });
  live.outage = true;
  for (const subscriber of live.subscribers) live.waiting.add(subscriber);
  retrySoon();
};

const listen = async () => {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) throw new Error("DATABASE_URL is not configured.");
  const client = new Client({ connectionString });
  client.on("error", (error) => drop(client, error));
  client.on("end", () => drop(client));
  client.on("notification", ({ channel, payload = "" }) => {
    if (live.client !== client) return;
    for (const subscriber of live.subscribers) {
      subscriber.onNotification(channel, payload);
    }
  });
  try {
    await client.connect();
    for (const channel of CHANNELS) await client.query(`LISTEN ${channel}`);
  } catch (error) {
    end(client);
    throw error;
  }
  if (live.subscribers.size === 0) {
    end(client);
    return;
  }
  live.client = client;
  if (live.outage) {
    live.outage = false;
    console.info("[db] Database notifications reconnected.");
  }
  const waiting = [...live.waiting];
  live.waiting.clear();
  for (const subscriber of waiting) subscriber.onListening?.();
};

const connect = () => {
  if (
    live.client ||
    live.connecting ||
    live.retry ||
    live.subscribers.size === 0
  ) {
    return;
  }
  live.connecting = true;
  void listen()
    .catch((error) => {
      // One warning per outage; the retries that follow stay quiet.
      if (!live.outage) {
        live.outage = true;
        console.warn("[db] Database notifications unavailable; retrying.", {
          error: message(error),
        });
      }
    })
    .finally(() => {
      live.connecting = false;
      if (!live.client) retrySoon();
    });
};

/**
 * Calls `onNotification` for every job, update, storage change, and file text
 * notice until the returned function runs. Never throws: while PostgreSQL is
 * unreachable it keeps retrying, and calls `onListening` once it is back.
 */
export function listenForNotifications(subscriber: NotificationSubscriber) {
  live.subscribers.add(subscriber);
  if (live.client) {
    queueMicrotask(() => {
      if (live.subscribers.has(subscriber)) subscriber.onListening?.();
    });
  } else {
    live.waiting.add(subscriber);
  }
  connect();
  return () => {
    live.subscribers.delete(subscriber);
    live.waiting.delete(subscriber);
    if (live.subscribers.size > 0) return;
    if (live.retry) clearTimeout(live.retry);
    live.retry = null;
    live.outage = false;
    const client = live.client;
    live.client = null;
    if (client) end(client);
  };
}
