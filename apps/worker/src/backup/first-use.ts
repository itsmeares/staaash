import { setTimeout as delay } from "node:timers/promises";

import { requestBackupCheck } from "@staaash/db/backups";
import { isInUse, readRestore } from "@staaash/db/restores";

import { WorkerRunner } from "../runner.js";
import { waitForMigrations } from "../startup-readiness.js";
import {
  writeHeartbeat,
  type WorkerStoragePaths,
} from "../storage-maintenance.js";
import { restoreIfAsked } from "./restore.js";

const LOOK_EVERY_MS = 2_000;

/**
 * Until someone uses this Staaash, the worker only looks for backups and
 * restores the one that is asked for. Nothing else may use the tables then,
 * because a restore replaces them.
 */
export const waitForFirstUse = async ({
  storagePaths,
  workerId,
  signal,
  lookEveryMs = LOOK_EVERY_MS,
}: {
  storagePaths: WorkerStoragePaths;
  workerId: string;
  signal: AbortSignal;
  lookEveryMs?: number;
}) => {
  const { heartbeatPath } = storagePaths;
  let announced = false;
  for (;;) {
    await restoreIfAsked(storagePaths, signal);
    await waitForMigrations({ heartbeatPath, signal });
    if (await isInUse()) return;
    if (!announced)
      console.info("[worker] Waiting for the first account or a restore.");
    announced = true;
    await requestBackupCheck();
    const runner = new WorkerRunner({ workerId, storagePaths, lane: "backup" });
    const running = runner.start();
    try {
      // A database that does not answer for a moment changes nothing here.
      while (
        !(await Promise.all([readRestore(), isInUse()]).then(
          ([restore, used]) => restore || used,
          () => false,
        ))
      ) {
        await writeHeartbeat(heartbeatPath);
        await delay(lookEveryMs, undefined, { signal });
      }
    } finally {
      await runner.stop();
      await running;
    }
  }
};
