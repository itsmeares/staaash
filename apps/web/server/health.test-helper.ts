import type { buildInstanceHealthSummary } from "./health";

type Parts = Parameters<typeof buildInstanceHealthSummary>[0];

/** Every part of an instance that works. */
export const healthyParts: Parts = {
  databaseStatus: "healthy",
  storageStatus: "healthy",
  worker: {
    status: "healthy",
    lastSeenAt: "2026-03-01T00:00:00.000Z",
    message: "Worker heartbeat is current.",
  },
  queue: {
    probeStatus: "healthy",
    queued: 0,
    running: 0,
    failed: 0,
    dead: 0,
    cancelled: 0,
    staleRunning: 0,
    status: "healthy",
  },
  reconciliation: {
    status: "healthy",
    runStatus: "succeeded",
    lastCompletedAt: "2026-04-09T10:00:00.000Z",
    missingOriginalCount: 0,
    orphanedStorageCount: 0,
    message: "Latest restore check completed without issues.",
  },
  storageWarnings: {
    status: "healthy",
    freeBytes: 10n,
    totalBytes: 20n,
    message: "Disk capacity is healthy.",
  },
  versionInfo: {
    currentVersion: "0.3.0-beta.1",
    lastUpdateCheckAt: null,
    updateStatus: "unchecked",
    latestVersion: null,
  },
};
