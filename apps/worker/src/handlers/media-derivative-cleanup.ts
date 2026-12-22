import { type Db, getDb } from "@staaash/db/client";
import {
  recoverOrphanedDerivativeGenerations,
  type BackgroundJobRecord,
} from "@staaash/db/jobs";
import {
  type MediaDerivativeRecord,
  DERIVATIVE_KIND_PREVIEW,
  DERIVATIVE_STATUS_PROCESSING,
  DERIVATIVE_STATUS_QUEUED,
  DERIVATIVE_STATUS_READY,
} from "@staaash/db/media-derivatives";

import type { WorkerStoragePaths } from "../storage-maintenance.js";
import {
  calculateStorageChecksumIfPresent,
  runWorkerStorageMutation,
} from "../durable-storage-mutation.js";

const DEFAULT_RETENTION_DAYS = 14;

const isFileProtectedByFolderShare = async (
  db: Db,
  fileId: string,
  now: Date,
): Promise<boolean> => {
  const file = await db
    .selectFrom("File")
    .select("folderId")
    .where("id", "=", fileId)
    .executeTakeFirst();

  let folderId = file?.folderId ?? null;

  while (folderId) {
    const activeShare = await db
      .selectFrom("ShareLink")
      .select("id")
      .where("folderId", "=", folderId)
      .where("revokedAt", "is", null)
      .where("expiresAt", ">", now)
      .limit(1)
      .executeTakeFirst();

    if (activeShare) return true;

    const folder: { parentId: string | null } | undefined = await db
      .selectFrom("Folder")
      .select("parentId")
      .where("id", "=", folderId)
      .executeTakeFirst();

    folderId = folder?.parentId ?? null;
  }

  return false;
};

const latestDerivativeReference = (derivative: MediaDerivativeRecord) =>
  [
    derivative.lastViewedAt,
    derivative.lastSharedAt,
    derivative.generatedAt,
    derivative.updatedAt,
  ]
    .filter((date): date is Date => date !== null)
    .reduce((latest, date) => (date > latest ? date : latest), new Date(0));

const hasDirectShare = async (
  db: Db,
  derivative: MediaDerivativeRecord,
  now: Date,
) =>
  (await db
    .selectFrom("ShareLink")
    .select("id")
    .where("fileId", "=", derivative.fileId)
    .where("revokedAt", "is", null)
    .where("expiresAt", ">", now)
    .limit(1)
    .executeTakeFirst()) !== undefined;

const hasActiveGeneration = async (db: Db, derivativeId: string) =>
  (await db
    .selectFrom("MediaDerivative")
    .select("id")
    .where("id", "=", derivativeId)
    .where("status", "in", [
      DERIVATIVE_STATUS_QUEUED,
      DERIVATIVE_STATUS_PROCESSING,
    ])
    .executeTakeFirst()) !== undefined;

const purgeDerivative = async ({
  db,
  derivative,
  storagePaths,
}: {
  db: Db;
  derivative: MediaDerivativeRecord & { storageKey: string };
  storagePaths: WorkerStoragePaths;
}) => {
  const file = await db
    .selectFrom("File")
    .select(["ownerUserId", "storageKey"])
    .where("id", "=", derivative.fileId)
    .executeTakeFirst();
  if (!file) return;
  const checksum = await calculateStorageChecksumIfPresent(
    storagePaths.filesRoot,
    derivative.storageKey,
  );
  await runWorkerStorageMutation({
    mutationId: `derivative-purge-${derivative.id}-${derivative.storageRevision}`,
    kind: "derivative_purge",
    ownerUserId: file.ownerUserId,
    idempotencyKey: `derivative-purge:${derivative.id}:${derivative.storageRevision}`,
    storagePaths,
    // A purge of the original also deletes this derivative.
    readStorageKeys: [file.storageKey],
    metadataOperations: [
      {
        action: "update",
        entityType: "derivative",
        entityId: derivative.id,
        preRevision: derivative.storageRevision,
        data: { status: "stale", storageKey: null, sizeBytes: null },
      },
    ],
    steps: [
      {
        action: "delete_file",
        targetKey: derivative.storageKey,
        expectedNodeType: "file",
        expectedSizeBytes: derivative.sizeBytes,
        expectedChecksum: checksum,
      },
    ],
    entities: [
      {
        entityType: "derivative",
        entityId: derivative.id,
        preRevision: derivative.storageRevision,
        postRevision: derivative.storageRevision + 1,
        beforeJson: { storageKey: derivative.storageKey },
        afterJson: { status: "stale" },
      },
    ],
  });
};

const processDerivativeCandidate = async ({
  db,
  derivative,
  now,
  retentionCutoff,
  storagePaths,
}: {
  db: Db;
  derivative: MediaDerivativeRecord;
  now: Date;
  retentionCutoff: Date;
  storagePaths: WorkerStoragePaths;
}) => {
  if (latestDerivativeReference(derivative) >= retentionCutoff) return;
  if (await hasDirectShare(db, derivative, now)) return;
  if (await isFileProtectedByFolderShare(db, derivative.fileId, now)) return;
  if (await hasActiveGeneration(db, derivative.id)) return;
  if (!derivative.storageKey) return;
  await purgeDerivative({
    db,
    derivative: { ...derivative, storageKey: derivative.storageKey },
    storagePaths,
  });
};

export const handleMediaDerivativeCleanup = async (
  _job: BackgroundJobRecord,
  storagePaths: WorkerStoragePaths,
): Promise<void> => {
  const db = getDb();
  const now = new Date();
  await recoverOrphanedDerivativeGenerations(now);

  const rawSettings = await db
    .selectFrom("SystemSettings")
    .select("mediaPreviewRetentionDays")
    .where("id", "=", "singleton")
    .executeTakeFirst();

  const retentionDays =
    rawSettings?.mediaPreviewRetentionDays ?? DEFAULT_RETENTION_DAYS;

  if (retentionDays === 0) {
    return;
  }

  const retentionMs = retentionDays * 24 * 60 * 60 * 1000;
  const retentionCutoff = new Date(now.getTime() - retentionMs);

  // Thumbnails and posters are small and stay until their file is purged.
  const candidates = await db
    .selectFrom("MediaDerivative")
    .selectAll()
    .where("kind", "=", DERIVATIVE_KIND_PREVIEW)
    .where("status", "=", DERIVATIVE_STATUS_READY)
    .where("storageKey", "is not", null)
    .execute();

  for (const derivative of candidates) {
    await processDerivativeCandidate({
      db,
      now,
      retentionCutoff,
      derivative,
      storagePaths,
    });
  }
};
