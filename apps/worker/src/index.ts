import os from "node:os";
import { access, constants, mkdir, rm } from "node:fs/promises";
import path from "node:path";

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

import { getWorkerStoragePaths } from "./storage-maintenance.js";
import { areFilesThere } from "./files-folder.js";
import { detectFfmpeg } from "./ffmpeg.js";
import { detectLibraw, removeStaleRawWorkFolders } from "./raw.js";
import { detectTextTools } from "./text/read.js";
import { LONGEST_JOB_MS, schedulePeriodicJobs } from "./job-registry.js";
import { waitForFirstUse } from "./backup/first-use.js";
import { WorkerRunner } from "./runner.js";
import { resolveWorkerVersion } from "./runtime-version.js";
import { recoverStorageMutations } from "./handlers/storage-mutation-recovery.js";
import { recoverUnjournaledUserStorageProvisioning } from "./user-storage-provisioning.js";
import { waitForStorageProtocolReady } from "./startup-readiness.js";

fillDatabaseUrl(process.env);

const storagePaths = getWorkerStoragePaths();
const workerId = `${os.hostname()}-${process.pid}-${Date.now()}`;
const workerVersion = resolveWorkerVersion();
const maintenanceMs = 60_000;
const workers = (
  ["general", "small-archive", "small-media", "text", "backup"] as const
).map((lane) => {
  const id = `${workerId}-${lane}`;
  return { id, lane };
});

const runMaintenance = async () => {
  if (!(await areFilesThere(storagePaths.filesRoot))) return;
  await recoverUnjournaledUserStorageProvisioning({ storagePaths });
  // Fixes stopped changes that have one right answer; the runner's storage
  // lanes then run them.
  await reviewStoppedStorageMutations({ filesRoot: storagePaths.filesRoot });
  await pruneSucceededStorageMutationResults(
    new Date(Date.now() - 7 * 24 * 60 * 60 * 1_000),
  );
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

/**
 * Before the first job: one that was stopped with its worker would find its own
 * change still open and wait a minute for the next try.
 */
const finishStoppedChanges = async () => {
  if (!(await areFilesThere(storagePaths.filesRoot))) return;
  await recoverStorageMutations({
    storagePaths,
    // These can take long, and no job waits for them.
    excludeKinds: ["batch_move", "clear_trash"],
  });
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
  await access(storagePaths.tmpRoot, constants.W_OK);
  // Releases up to 2.3 wrote here every 30 seconds, so the disk never slept.
  await rm(path.join(storagePaths.tmpRoot, "worker-heartbeat.json"), {
    force: true,
  });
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

  await waitForStorageProtocolReady();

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
  await finishStoppedChanges().catch((error: unknown) => {
    console.warn("[worker] Stopped changes are tried again later.", {
      error: error instanceof Error ? error.message : "Unknown error.",
    });
  });

  const maintenanceTimer = setInterval(() => {
    void runMaintenanceSafely();
  }, maintenanceMs);

  const runners = workers.map(
    ({ id, lane }) => new WorkerRunner({ workerId: id, storagePaths, lane }),
  );

  const stop = async (signal: NodeJS.Signals) => {
    console.info("[worker] Shutdown requested.", { signal });
    clearInterval(maintenanceTimer);
    await Promise.all(runners.map((runner) => runner.stop()));
    await Promise.all(
      workers.map(({ id }) =>
        markWorkerInstanceStopped({ id }).catch(() => undefined),
      ),
    );
    process.exit(0);
  };

  process.once("SIGINT", (signal) => void stop(signal));
  process.once("SIGTERM", (signal) => void stop(signal));

  await Promise.all(runners.map((runner) => runner.start()));
};

void main().catch((error) => {
  console.error("[worker] Fatal startup error.", {
    error:
      describeStorageAccessError(error) ??
      (error instanceof Error ? error.message : "Unknown error."),
  });
  process.exit(1);
});
