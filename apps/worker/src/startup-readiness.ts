import { setTimeout as delay } from "node:timers/promises";

import { getDb } from "@staaash/db/client";
import { areMigrationsApplied } from "@staaash/db/health";

import { writeHeartbeat } from "./storage-maintenance.js";

/** False until the drive is set up. */
const isStorageProtocolReady = async () => {
  const instance = await getDb()
    .selectFrom("Instance")
    .select("storageProtocolVersion")
    .where("id", "=", "singleton")
    .executeTakeFirst();
  if (instance && instance.storageProtocolVersion !== 2) {
    throw new Error(
      "This drive was made before Staaash 1.0. Start Staaash 2.2 on it once, then update again.",
    );
  }
  return Boolean(instance);
};

const readStorageProtocolReadySafely = async () => {
  try {
    return await isStorageProtocolReady();
  } catch (error) {
    console.warn("[worker] Storage readiness probe failed; retrying.", {
      error: error instanceof Error ? error.message : "Unknown error.",
    });
    return false;
  }
};

export const waitForStorageProtocolReady = async ({
  heartbeatPath,
  retryDelayMs = 5_000,
}: {
  heartbeatPath: string;
  retryDelayMs?: number;
}) => {
  while (!(await readStorageProtocolReadySafely())) {
    await writeHeartbeat(heartbeatPath);
    await delay(retryDelayMs);
  }
};

const readMigrationsAppliedSafely = async () => {
  try {
    return { ready: await areMigrationsApplied() };
  } catch (error) {
    return {
      ready: false,
      reason: error instanceof Error ? error.message : "Unknown error.",
    };
  }
};

/**
 * The web server runs the migrations as it starts. The worker waits here
 * before its first query, however long they take, so it never reads a table
 * that is not there yet. No container has to stay stopped for this to work.
 */
export const waitForMigrations = async ({
  heartbeatPath,
  retryDelayMs = 3_000,
  signal,
}: {
  heartbeatPath: string;
  retryDelayMs?: number;
  signal?: AbortSignal;
}) => {
  let last: string | undefined;
  for (;;) {
    const { ready, reason } = await readMigrationsAppliedSafely();
    if (ready) {
      if (last !== undefined)
        console.info("[worker] Database migrations done.");
      return;
    }
    const message = reason ?? "Migrations are still running.";
    // Logged when the reason changes, not every few seconds.
    if (message !== last)
      console.info("[worker] Waiting for database migrations.", {
        reason: message,
      });
    last = message;
    await writeHeartbeat(heartbeatPath);
    await delay(retryDelayMs, undefined, { signal });
  }
};
