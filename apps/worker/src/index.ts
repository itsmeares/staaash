import os from "node:os";
import { mkdir } from "node:fs/promises";

import { describeStorageAccessError } from "@staaash/config";
import { fillDatabaseUrl } from "@staaash/db/database-url";
import {
  markWorkerInstanceStopped,
  registerWorkerInstance,
  recoverOrphanedDerivativeGenerations,
} from "@staaash/db/jobs";
import { pruneSucceededStorageMutationResults } from "@staaash/db/storage-mutations";
import { reviewStoppedStorageMutations } from "@staaash/db/storage-review";
import { verifyCommittedStorageUsage } from "@staaash/db/reconciliation";

import {
  getWorkerStoragePaths,
  recoverPendingDeletes,
  writeHeartbeat,
} from "./storage-maintenance.js";
import { areFilesThere } from "./files-folder.js";
import { detectFfmpeg } from "./ffmpeg.js";
import { detectLibraw, removeStaleRawWorkFolders } from "./raw.js";
import { detectTextTools } from "./text/read.js";
import { LONGEST_JOB_MS, schedulePeriodicJobs } from "./job-registry.js";
import { waitForFirstUse } from "./backup/first-use.js";
import { WorkerRunner } from "./runner.js";
import { resolveWorkerVersion } from "./runtime-version.js";
import { recoverStorageMutations } from "./handlers/storage-mutation-recovery.js";
import {
  finalizeStorageProtocol,
  initializeStorageProtocol,
  recoverUnjournaledUserStorageProvisioning,
} from "./storage-protocol-cutover.js";
import { waitForStorageProtocolReady } from "./startup-readiness.js";

fillDatabaseUrl(process.env);

const storagePaths = getWorkerStoragePaths();
const workerId = `${os.hostname()}-${process.pid}-${Date.now()}`;
const workerVersion = resolveWorkerVersion();
const workerHeartbeatMs = 30_000;
const maintenanceMs = 60_000;
const workers = (
  ["general", "small-archive", "small-media", "text", "backup"] as const
).map((lane) => {
  const id = `${workerId}-${lane}`;
  return { id, lane };
});

const runMaintenance = async () => {
  if (!(await areFilesThere(storagePaths.filesRoot))) return;
  await recoverPendingDeletes({
    filesRoot: storagePaths.filesRoot,
    pendingDeleteRoot: storagePaths.pendingDeleteRoot,
  });
  await initializeStorageProtocol({ storagePaths });
  await recoverUnjournaledUserStorageProvisioning({ storagePaths });
  // Fixes stopped changes that have one right answer; recovery then runs them.
  await reviewStoppedStorageMutations({ filesRoot: storagePaths.filesRoot });
  await recoverStorageMutations({
    storagePaths,
    // The runner's storage lanes run these as soon as they are handed off.
    excludeKinds: ["batch_move", "clear_trash"],
  });
  await pruneSucceededStorageMutationResults(
    new Date(Date.now() - 7 * 24 * 60 * 60 * 1_000),
  );
  await finalizeStorageProtocol({ storagePaths });
  // A file copy inside a RAW read has no timeout of its own, so a folder is
  // only known to be left over once the job that made it was stopped.
  await removeStaleRawWorkFolders(
    storagePaths.tmpRoot,
    LONGEST_JOB_MS + 60 * 60_000,
  );
};

let maintenanceInFlight: Promise<void> | null = null;

const runMaintenanceSafely = () => {
  if (maintenanceInFlight) return maintenanceInFlight;
  const run = runMaintenance()
    .catch((error) => {
      console.warn("[worker] Maintenance failed; retrying later.", {
        error: error instanceof Error ? error.message : "Unknown error.",
      });
    })
    .finally(() => {
      if (maintenanceInFlight === run) {
        maintenanceInFlight = null;
      }
    });
  maintenanceInFlight = run;
  return run;
};

const untilFirstUse = async () => {
  const stopping = new AbortController();
  const stop = () => stopping.abort();
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  try {
    await waitForFirstUse({
      storagePaths,
      workerId: workers[4].id,
      signal: stopping.signal,
    });
  } catch (error) {
    if (!stopping.signal.aborted) throw error;
  }
  if (stopping.signal.aborted) process.exit(0);
  process.off("SIGINT", stop);
  process.off("SIGTERM", stop);
};

const main = async () => {
  await mkdir(storagePaths.tmpRoot, { recursive: true });
  await writeHeartbeat(storagePaths.heartbeatPath);
  await untilFirstUse();
  await verifyCommittedStorageUsage();
  const [ffmpegHealth, textTools, librawVersion] = await Promise.all([
    detectFfmpeg(),
    detectTextTools(),
    detectLibraw(),
  ]);

  for (const worker of workers) {
    await registerWorkerInstance({
      id: worker.id,
      hostname: os.hostname(),
      pid: process.pid,
      version: workerVersion,
      metadataJson: {
        platform: process.platform,
        node: process.version,
        lane: worker.lane,
        // The admin page shows what the text reader can do on this machine.
        ...(worker.lane === "text"
          ? { cpus: os.availableParallelism(), textTools }
          : {}),
      },
    });
  }

  await waitForStorageProtocolReady({
    runMaintenance: runMaintenanceSafely,
    heartbeatPath: storagePaths.heartbeatPath,
  });

  if (!ffmpegHealth.available) {
    console.warn(
      "[worker] FFmpeg not available — media preview generation disabled.",
      { error: ffmpegHealth.lastProbeError },
    );
  } else {
    console.info("[worker] FFmpeg detected.", {
      ffmpegVersion: ffmpegHealth.ffmpegVersion,
      ffprobeVersion: ffmpegHealth.ffprobeVersion,
    });
  }

  if (librawVersion === null) {
    console.warn(
      "[worker] LibRaw not available — RAW photos keep only their download.",
    );
  } else {
    console.info("[worker] LibRaw detected.", { librawVersion });
  }

  if (!textTools.pdftotext || !textTools.tesseract) {
    console.warn("[worker] Some file text readers are missing.", {
      pdftotext: textTools.pdftotext !== null,
      tesseract: textTools.tesseract !== null,
    });
  }

  await recoverOrphanedDerivativeGenerations();
  await schedulePeriodicJobs(new Date(), { runMissingImmediately: true });
  await runMaintenanceSafely();

  const heartbeatTimer = setInterval(() => {
    void writeHeartbeat(storagePaths.heartbeatPath);
  }, workerHeartbeatMs);

  const maintenanceTimer = setInterval(() => {
    void runMaintenanceSafely();
  }, maintenanceMs);

  const generalRunner = new WorkerRunner({
    workerId: workers[0].id,
    storagePaths,
  });
  const smallArchiveRunner = new WorkerRunner({
    workerId: workers[1].id,
    storagePaths,
    lane: "small-archive",
  });
  const smallMediaRunner = new WorkerRunner({
    workerId: workers[2].id,
    storagePaths,
    lane: "small-media",
  });
  const textRunner = new WorkerRunner({
    workerId: workers[3].id,
    storagePaths,
    lane: "text",
  });
  const backupRunner = new WorkerRunner({
    workerId: workers[4].id,
    storagePaths,
    lane: "backup",
  });

  const stop = async (signal: NodeJS.Signals) => {
    console.info("[worker] Shutdown requested.", { signal });
    clearInterval(heartbeatTimer);
    clearInterval(maintenanceTimer);
    await Promise.all([
      generalRunner.stop(),
      smallArchiveRunner.stop(),
      smallMediaRunner.stop(),
      textRunner.stop(),
      backupRunner.stop(),
    ]);
    await Promise.all(
      workers.map(({ id }) =>
        markWorkerInstanceStopped({ id }).catch(() => undefined),
      ),
    );
    process.exit(0);
  };

  process.once("SIGINT", (signal) => void stop(signal));
  process.once("SIGTERM", (signal) => void stop(signal));

  await Promise.all([
    generalRunner.start(),
    smallArchiveRunner.start(),
    smallMediaRunner.start(),
    textRunner.start(),
    backupRunner.start(),
  ]);
};

void main().catch((error) => {
  console.error("[worker] Fatal startup error.", {
    error:
      describeStorageAccessError(error) ??
      (error instanceof Error ? error.message : "Unknown error."),
  });
  process.exit(1);
});
