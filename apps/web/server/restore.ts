import type { RestoreReconciliationRunRecord } from "@staaash/db/reconciliation";

import type {
  HealthCheckStatus,
  RestoreReconciliationHealthSummary,
} from "@/server/types";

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
  const summary = (status: HealthCheckStatus, message: string) => ({
    status,
    message,
    runStatus: run?.status ?? null,
    lastCompletedAt: run?.completedAt?.toISOString() ?? null,
    missingOriginalCount: run?.missingOriginalCount ?? 0,
    orphanedStorageCount: run?.orphanedStorageCount ?? 0,
  });
  // The check only runs when an admin starts it, so most instances never
  // need it. Never having run is not a problem to report.
  if (!run) return summary("healthy", "Not run yet. Run it after a restore.");
  if (run.status === "queued")
    return summary("warning", "Restore check is queued.");
  if (run.status === "running")
    return summary("warning", "Restore check is running.");
  if (run.status === "failed")
    return summary("error", run.lastError ?? "Restore check failed.");

  const findings = listFindings([
    [run.missingOriginalCount, "missing original", "missing originals"],
    [
      run.orphanedStorageCount,
      "orphaned storage file",
      "orphaned storage files",
    ],
    [
      run.details.damagedVersions?.length ?? 0,
      "damaged older version",
      "damaged older versions",
    ],
  ]);
  return findings
    ? summary("warning", `Latest restore check found ${findings}.`)
    : summary("healthy", "Latest restore check completed without issues.");
};
