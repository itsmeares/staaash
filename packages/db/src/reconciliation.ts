import { getDb, sql, toJson, type Updateable } from "./client";
import type { DB, RestoreReconciliationStatus } from "./generated/database";

export const rebuildFolderSizeTotals = async () => {
  await sql`
    SELECT staaash_rebuild_folder_sizes(array_agg(id))::text FROM "Folder"
  `.execute(getDb());
};

export const verifyCommittedStorageUsage = async () => {
  const client = getDb();
  const mismatches = (
    await sql<{ id: string }>`
    SELECT u.id FROM "User" u
    LEFT JOIN (
      SELECT "ownerUserId", SUM("sizeBytes") AS bytes FROM (
        SELECT "ownerUserId", "sizeBytes" FROM "File"
        UNION ALL SELECT "ownerUserId", "sizeBytes" FROM "FileVersion"
      ) rows GROUP BY "ownerUserId"
    ) totals ON totals."ownerUserId" = u.id
    WHERE u."committedStorageBytes" IS DISTINCT FROM COALESCE(totals.bytes, 0)
  `.execute(client)
  ).rows;
  if (mismatches.length === 0) return;
  await client
    .updateTable("User")
    .set({ committedStorageBytes: null })
    .where(
      "id",
      "in",
      mismatches.map(({ id }) => id),
    )
    .execute();
  throw new Error(
    "Committed storage usage does not match file metadata. A startup audit failure prevents web and worker startup for the entire instance, even if only one account is affected. A restore audit failure stops reconciliation. Affected totals remain unavailable. Stop all writers, investigate the mismatch, and rebuild usage before restarting.",
  );
};

export type RestoreReconciliationIssueDetails = {
  missingOriginals: Array<{
    fileId: string;
    storageKey: string;
  }>;
  orphanedStorageKeys: string[];
  mutationTrackedStorageKeys?: string[];
  recoveryRequiredMutations?: Array<{
    id: string;
    kind: string;
  }>;
  checksumMismatches?: Array<{
    fileId: string;
    storageKey: string;
  }>;
  /** Older versions whose bytes are gone or differ from what was kept. */
  damagedVersions?: Array<{
    fileId: string;
    versionId: string;
    storageKey: string;
  }>;
};

export type RestoreReconciliationRunRecord = {
  id: string;
  status: RestoreReconciliationStatus;
  triggeredByUserId: string | null;
  backgroundJobId: string | null;
  startedAt: Date | null;
  completedAt: Date | null;
  missingOriginalCount: number;
  orphanedStorageCount: number;
  details: RestoreReconciliationIssueDetails;
  lastError: string | null;
  createdAt: Date;
  updatedAt: Date;
};

type RestoreReconciliationRunRow = Omit<
  RestoreReconciliationRunRecord,
  "details"
> & {
  detailsJson: unknown;
};

const emptyDetails = (): RestoreReconciliationIssueDetails => ({
  missingOriginals: [],
  orphanedStorageKeys: [],
});

const toRunRecord = (
  record: RestoreReconciliationRunRow,
): RestoreReconciliationRunRecord => ({
  ...record,
  details: {
    ...emptyDetails(),
    ...(record.detailsJson as RestoreReconciliationIssueDetails | null),
  },
});

export const ensureRestoreReconciliationRun = async ({
  triggeredByUserId,
  backgroundJobId,
}: {
  triggeredByUserId: string | null;
  backgroundJobId: string;
}): Promise<RestoreReconciliationRunRecord> => {
  // The worker can create this row before the scheduling request does.
  const created = await getDb()
    .insertInto("RestoreReconciliationRun")
    .values({
      status: "queued",
      triggeredByUserId,
      backgroundJobId,
      detailsJson: toJson(emptyDetails()),
    })
    .onConflict((conflict) => conflict.column("backgroundJobId").doNothing())
    .returningAll()
    .executeTakeFirst();
  return toRunRecord(
    created ??
      (await getDb()
        .selectFrom("RestoreReconciliationRun")
        .selectAll()
        .where("backgroundJobId", "=", backgroundJobId)
        .executeTakeFirstOrThrow()),
  );
};

export const findRestoreReconciliationRunByBackgroundJobId = async (
  backgroundJobId: string,
): Promise<RestoreReconciliationRunRecord | null> => {
  const record = await getDb()
    .selectFrom("RestoreReconciliationRun")
    .selectAll()
    .where("backgroundJobId", "=", backgroundJobId)
    .executeTakeFirst();

  return record ? toRunRecord(record) : null;
};

export const readLatestRestoreReconciliationRun = async () =>
  (await listRecentRestoreReconciliationRuns({ limit: 1 }))[0] ?? null;

export const listRecentRestoreReconciliationRuns = async ({
  limit = 5,
}: {
  limit?: number;
} = {}): Promise<RestoreReconciliationRunRecord[]> => {
  return (
    await getDb()
      .selectFrom("RestoreReconciliationRun")
      .selectAll()
      .orderBy("createdAt", "desc")
      .orderBy("id", "desc")
      .limit(Math.max(1, Math.min(limit, 20)))
      .execute()
  ).map(toRunRecord);
};

const updateRun = async (
  backgroundJobId: string,
  data: Updateable<DB["RestoreReconciliationRun"]>,
): Promise<RestoreReconciliationRunRecord> =>
  toRunRecord(
    await getDb()
      .updateTable("RestoreReconciliationRun")
      .set(data)
      .where("backgroundJobId", "=", backgroundJobId)
      .returningAll()
      .executeTakeFirstOrThrow(),
  );

export const markRestoreReconciliationRunRunning = (backgroundJobId: string) =>
  updateRun(backgroundJobId, {
    status: "running",
    startedAt: new Date(),
    completedAt: null,
    lastError: null,
  });

export const markRestoreReconciliationRunQueued = (
  backgroundJobId: string,
  lastError: string,
) =>
  updateRun(backgroundJobId, {
    status: "queued",
    completedAt: null,
    lastError,
  });

export const completeRestoreReconciliationRun = (
  backgroundJobId: string,
  details: RestoreReconciliationIssueDetails,
) =>
  updateRun(backgroundJobId, {
    status: "succeeded",
    completedAt: new Date(),
    missingOriginalCount: details.missingOriginals.length,
    orphanedStorageCount: details.orphanedStorageKeys.length,
    detailsJson: toJson(details),
    lastError: null,
  });

export const failRestoreReconciliationRun = (
  backgroundJobId: string,
  lastError: string,
) =>
  updateRun(backgroundJobId, {
    status: "failed",
    completedAt: new Date(),
    lastError,
  });
