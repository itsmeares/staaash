import { type Db, getDb, sql } from "@staaash/db/client";
import type { BackgroundJobRecord } from "@staaash/db/jobs";
import type { WorkerStoragePaths } from "../storage-maintenance.js";
import { assertStorageFilesystemSupported } from "@staaash/db/storage-mutation-executor";
import {
  hashStorageMutationRequest,
  claimStorageMutation,
  prepareStorageMutationParent,
} from "@staaash/db/storage-mutations";
import { recoverStorageMutationParent } from "./storage-mutation-parent-recovery.js";
import type { TrashItemIdentity } from "./trash-retention-eligibility.js";

// The column default, for a drive whose settings were never saved.
const DEFAULT_TRASH_RETENTION_DAYS = 30;

type RetentionItem = TrashItemIdentity & {
  id: string;
  kind: "file" | "folder";
};

/**
 * Expired items that went to Trash themselves. One whose folder went in the
 * same action is purged with that folder. A folder trashed before 1.0 has no
 * folder of its own and cannot be purged, so it stays and the rest goes.
 */
const readExpiredItems = async (db: Db, cutoff: Date) => {
  const read = (kind: "file" | "folder") => sql`
    SELECT ${kind}::text AS "kind", item."id", item."ownerUserId",
      item."deletedAt", item."storageRevision", item."trashEntryId"
    FROM ${sql.table(kind === "file" ? "File" : "Folder")} item
    LEFT JOIN "Folder" parent
      ON parent."id" = item.${sql.ref(kind === "file" ? "folderId" : "parentId")}
    WHERE item."deletedAt" <= ${cutoff}
      AND (parent."deletedAt" IS NULL
        OR parent."trashEntryId" IS DISTINCT FROM item."trashEntryId")
      AND NOT EXISTS (
        SELECT 1 FROM "TrashEntry" entry
        WHERE entry."id" = item."trashEntryId"
          AND entry."rootKind" = 'folder' AND entry."layoutVersion" = 'legacy'
      )`;
  const { rows } = await sql<{
    kind: "file" | "folder";
    id: string;
    ownerUserId: string;
    deletedAt: Date;
    storageRevision: number;
    trashEntryId: string | null;
  }>`${read("file")} UNION ALL ${read("folder")} ORDER BY "kind", "id"`.execute(
    db,
  );
  return rows;
};

const runRetentionParent = async ({
  job,
  ownerUserId,
  orderedItems,
  cutoff,
  storagePaths,
}: {
  job: BackgroundJobRecord;
  ownerUserId: string;
  orderedItems: RetentionItem[];
  cutoff: Date;
  storagePaths: WorkerStoragePaths;
}) => {
  await assertStorageFilesystemSupported(storagePaths.filesRoot);
  const intent = {
    version: 1,
    metadataOperations: [],
    cutoff: cutoff.toISOString(),
    orderedItems,
  };
  // The cutoff stays out of the hash: the trash days can change between
  // retries, and a retry must resume the parent the first attempt stored.
  const requestHash = hashStorageMutationRequest({
    kind: "trash_retention",
    jobId: job.id,
    ownerUserId,
  });
  const prepared = await prepareStorageMutationParent({
    kind: "trash_retention",
    ownerUserId,
    idempotencyKey: `trash-retention:${job.id}:${ownerUserId}`,
    requestHash,
    intentJson: intent,
  });
  if (prepared.mutation.status === "succeeded") return;
  const leaseOwner = `trash-retention:${process.pid}:${job.id}`;
  const claimed = await claimStorageMutation({
    id: prepared.mutation.id,
    leaseOwner,
  });
  if (!claimed) {
    throw new Error("Trash-retention parent is already recovering.");
  }
  await recoverStorageMutationParent({
    parent: claimed,
    leaseOwner,
    storagePaths,
  });
};

export const handleTrashRetention = async (
  job: BackgroundJobRecord,
  storagePaths: WorkerStoragePaths,
): Promise<void> => {
  const db = getDb();
  const settings = await db
    .selectFrom("SystemSettings")
    .select("trashRetentionDays")
    .where("id", "=", "singleton")
    .executeTakeFirst();
  const days = settings?.trashRetentionDays ?? DEFAULT_TRASH_RETENTION_DAYS;
  const cutoff = new Date(job.createdAt.getTime() - days * 24 * 60 * 60 * 1000);
  const expired = await readExpiredItems(db, cutoff);
  const errors: unknown[] = [];
  for (const ownerUserId of new Set(expired.map((item) => item.ownerUserId))) {
    // One person's stuck file must not keep everybody else's trash.
    await runRetentionParent({
      job,
      ownerUserId,
      orderedItems: expired
        .filter((item) => item.ownerUserId === ownerUserId)
        .map(({ ownerUserId: _owner, deletedAt, ...item }) => ({
          ...item,
          deletedAt: deletedAt.toISOString(),
        })),
      cutoff,
      storagePaths,
    }).catch((error: unknown) => errors.push(error));
  }
  if (errors.length) throw errors[0];
};
