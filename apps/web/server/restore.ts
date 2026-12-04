import type { RestoreReconciliationRunRecord } from "@staaash/db/reconciliation";

import type { RestoreReconciliationHealthSummary } from "@/server/types";

/** "2 missing originals and 1 damaged older version", leaving out zeros. */
const listFindings = (counts: Array<[number, string, string]>) => {
  const found = counts
    .filter(([count]) => count > 0)
    .map(([count, one, many]) => `${count} ${count === 1 ? one : many}`);
  return found.length > 1
    ? `${found.slice(0, -1).join(", ")} and ${found.at(-1)}`
    : found.join("");
};

export const buildRestoreReconciliationHealthSummary = (
  run: RestoreReconciliationRunRecord | null,
): RestoreReconciliationHealthSummary => {
  // The check only runs when an admin starts it, so most instances never
  // need it. Never having run is not a problem to report.
  if (!run) {
    return {
      status: "healthy",
      runStatus: null,
      lastCompletedAt: null,
      missingOriginalCount: 0,
      orphanedStorageCount: 0,
      message: "Not run yet. Run it after a restore.",
    };
  }

  if (run.status === "queued") {
    return {
      status: "warning",
      runStatus: run.status,
      lastCompletedAt: run.completedAt?.toISOString() ?? null,
      missingOriginalCount: run.missingOriginalCount,
      orphanedStorageCount: run.orphanedStorageCount,
      message: "Restore check is queued.",
    };
  }

  if (run.status === "running") {
    return {
      status: "warning",
      runStatus: run.status,
      lastCompletedAt: run.completedAt?.toISOString() ?? null,
      missingOriginalCount: run.missingOriginalCount,
      orphanedStorageCount: run.orphanedStorageCount,
      message: "Restore check is running.",
    };
  }

  if (run.status === "failed") {
    return {
      status: "error",
      runStatus: run.status,
      lastCompletedAt: run.completedAt?.toISOString() ?? null,
      missingOriginalCount: run.missingOriginalCount,
      orphanedStorageCount: run.orphanedStorageCount,
      message: run.lastError ?? "Restore check failed.",
    };
  }

  const damagedVersionCount = run.details.damagedVersions?.length ?? 0;
  if (
    run.missingOriginalCount > 0 ||
    run.orphanedStorageCount > 0 ||
    damagedVersionCount > 0
  ) {
    return {
      status: "warning",
      runStatus: run.status,
      lastCompletedAt: run.completedAt?.toISOString() ?? null,
      missingOriginalCount: run.missingOriginalCount,
      orphanedStorageCount: run.orphanedStorageCount,
      message: `Latest restore check found ${listFindings([
        [run.missingOriginalCount, "missing original", "missing originals"],
        [
          run.orphanedStorageCount,
          "orphaned storage file",
          "orphaned storage files",
        ],
        [
          damagedVersionCount,
          "damaged older version",
          "damaged older versions",
        ],
      ])}.`,
    };
  }

  return {
    status: "healthy",
    runStatus: run.status,
    lastCompletedAt: run.completedAt?.toISOString() ?? null,
    missingOriginalCount: 0,
    orphanedStorageCount: 0,
    message: "Latest restore check completed without issues.",
  };
};
