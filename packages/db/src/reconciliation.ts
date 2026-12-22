import { getDb, sql, toJson } from "./client";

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

export type RestoreReconciliationStatus =
  | "queued"
  | "running"
  | "succeeded"
  | "failed";

export type RestoreReconciliationMissingOriginal = {
  fileId: string;
  storageKey: string;
};

export type RestoreReconciliationIssueDetails = {
  missingOriginals: RestoreReconciliationMissingOriginal[];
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

const stringsFrom = (value: unknown) =>
  Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string")
    : [];

const missingOriginalsFrom = (
  value: unknown,
): RestoreReconciliationMissingOriginal[] =>
  Array.isArray(value)
    ? value.flatMap((item) => {
        if (!item || typeof item !== "object") return [];
        const row = item as Record<string, unknown>;
        return typeof row.fileId === "string" &&
          typeof row.storageKey === "string"
          ? [{ fileId: row.fileId, storageKey: row.storageKey }]
          : [];
      })
    : [];

const recoveryMutationsFrom = (value: unknown) =>
  Array.isArray(value)
    ? value.flatMap((item) => {
        if (!item || typeof item !== "object") return [];
        const row = item as Record<string, unknown>;
        return typeof row.id === "string" && typeof row.kind === "string"
          ? [{ id: row.id, kind: row.kind }]
          : [];
      })
    : [];

const normalizeDetails = (
  value: unknown,
): RestoreReconciliationIssueDetails => {
  if (!value || typeof value !== "object") {
    return emptyDetails();
  }

  const candidate = value as {
    missingOriginals?: unknown;
    orphanedStorageKeys?: unknown;
    mutationTrackedStorageKeys?: unknown;
    recoveryRequiredMutations?: unknown;
    checksumMismatches?: unknown;
    damagedVersions?: unknown;
  };

  const details: RestoreReconciliationIssueDetails = {
    missingOriginals: missingOriginalsFrom(candidate.missingOriginals),
    orphanedStorageKeys: stringsFrom(candidate.orphanedStorageKeys),
  };
  if (Array.isArray(candidate.mutationTrackedStorageKeys)) {
    details.mutationTrackedStorageKeys = stringsFrom(
      candidate.mutationTrackedStorageKeys,
    );
  }
  if (Array.isArray(candidate.recoveryRequiredMutations)) {
    details.recoveryRequiredMutations = recoveryMutationsFrom(
      candidate.recoveryRequiredMutations,
    );
  }
  if (Array.isArray(candidate.checksumMismatches)) {
    details.checksumMismatches = missingOriginalsFrom(
      candidate.checksumMismatches,
    );
  }
  if (Array.isArray(candidate.damagedVersions)) {
    details.damagedVersions = candidate.damagedVersions.flatMap((item) => {
      if (!item || typeof item !== "object") return [];
      const row = item as Record<string, unknown>;
      return typeof row.fileId === "string" &&
        typeof row.versionId === "string" &&
        typeof row.storageKey === "string"
        ? [
            {
              fileId: row.fileId,
              versionId: row.versionId,
              storageKey: row.storageKey,
            },
          ]
        : [];
    });
  }
  return details;
};

const toRunRecord = (
  record: RestoreReconciliationRunRow,
): RestoreReconciliationRunRecord => ({
  ...record,
  details: normalizeDetails(record.detailsJson),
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

export const readLatestRestoreReconciliationRun =
  async (): Promise<RestoreReconciliationRunRecord | null> => {
    const record = await getDb()
      .selectFrom("RestoreReconciliationRun")
      .selectAll()
      .orderBy("createdAt", "desc")
      .orderBy("id", "desc")
      .limit(1)
      .executeTakeFirst();

    return record ? toRunRecord(record) : null;
  };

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

export const markRestoreReconciliationRunRunning = async ({
  backgroundJobId,
  startedAt = new Date(),
}: {
  backgroundJobId: string;
  startedAt?: Date;
}): Promise<RestoreReconciliationRunRecord> => {
  return toRunRecord(
    await getDb()
      .updateTable("RestoreReconciliationRun")
      .set({ status: "running", startedAt, completedAt: null, lastError: null })
      .where("backgroundJobId", "=", backgroundJobId)
      .returningAll()
      .executeTakeFirstOrThrow(),
  );
};

export const markRestoreReconciliationRunQueued = async ({
  backgroundJobId,
  errorMessage,
}: {
  backgroundJobId: string;
  errorMessage: string;
}): Promise<RestoreReconciliationRunRecord> => {
  return toRunRecord(
    await getDb()
      .updateTable("RestoreReconciliationRun")
      .set({ status: "queued", completedAt: null, lastError: errorMessage })
      .where("backgroundJobId", "=", backgroundJobId)
      .returningAll()
      .executeTakeFirstOrThrow(),
  );
};

export const completeRestoreReconciliationRun = async ({
  backgroundJobId,
  details,
  completedAt = new Date(),
}: {
  backgroundJobId: string;
  details: RestoreReconciliationIssueDetails;
  completedAt?: Date;
}): Promise<RestoreReconciliationRunRecord> => {
  return toRunRecord(
    await getDb()
      .updateTable("RestoreReconciliationRun")
      .set({
        status: "succeeded",
        completedAt,
        missingOriginalCount: details.missingOriginals.length,
        orphanedStorageCount: details.orphanedStorageKeys.length,
        detailsJson: toJson(details),
        lastError: null,
      })
      .where("backgroundJobId", "=", backgroundJobId)
      .returningAll()
      .executeTakeFirstOrThrow(),
  );
};

export const failRestoreReconciliationRun = async ({
  backgroundJobId,
  errorMessage,
  completedAt = new Date(),
}: {
  backgroundJobId: string;
  errorMessage: string;
  completedAt?: Date;
}): Promise<RestoreReconciliationRunRecord> => {
  return toRunRecord(
    await getDb()
      .updateTable("RestoreReconciliationRun")
      .set({ status: "failed", completedAt, lastError: errorMessage })
      .where("backgroundJobId", "=", backgroundJobId)
      .returningAll()
      .executeTakeFirstOrThrow(),
  );
};
