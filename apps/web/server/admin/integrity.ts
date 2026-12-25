import {
  RESTORE_RECONCILE_JOB_KIND,
  ensureBackgroundJobScheduled,
} from "@staaash/db/jobs";
import {
  ensureRestoreReconciliationRun,
  findRestoreReconciliationRunByBackgroundJobId,
  listRecentRestoreReconciliationRuns,
} from "@staaash/db/reconciliation";

import { buildRestoreReconciliationHealthSummary } from "@/server/restore";

const RESTORE_RECONCILE_DEDUPE_KEY = "restore.reconcile.manual";

export const getAdminIntegritySummary = async () => {
  const recentRuns = await listRecentRestoreReconciliationRuns({
    limit: 5,
  });
  const latestRun = recentRuns[0] ?? null;

  return {
    health: buildRestoreReconciliationHealthSummary(latestRun),
    latestRun,
    recentRuns,
    hasActiveRun:
      latestRun?.status === "queued" || latestRun?.status === "running",
  };
};

export const enqueueAdminRestoreReconciliation = async (
  actorUserId: string,
  now = new Date(),
) => {
  const result = await ensureBackgroundJobScheduled({
    kind: RESTORE_RECONCILE_JOB_KIND,
    dedupeKey: RESTORE_RECONCILE_DEDUPE_KEY,
    runAt: now,
    payloadJson: {
      source: "admin-manual-restore-reconcile",
      triggeredByUserId: actorUserId,
    },
    windowEnd: now,
    now,
  });

  const run = result.created
    ? await ensureRestoreReconciliationRun({
        triggeredByUserId: actorUserId,
        backgroundJobId: result.job.id,
      })
    : await findRestoreReconciliationRunByBackgroundJobId(result.job.id);

  return {
    ...result,
    run,
  };
};
