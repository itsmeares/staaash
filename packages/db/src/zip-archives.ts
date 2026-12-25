import { getDb, sql, toJson } from "./client";
import { scheduleZipArchiveGenerate } from "./jobs";

export const ZIP_ARCHIVE_STATUS_QUEUED = "queued" as const;
export const ZIP_ARCHIVE_STATUS_PROCESSING = "processing" as const;
export const ZIP_ARCHIVE_STATUS_READY = "ready" as const;
export const ZIP_ARCHIVE_STATUS_FAILED = "failed" as const;

export type ZipArchiveRecord = {
  id: string;
  userId: string;
  contentKey: string;
  idsJson: unknown;
  status: string;
  storageKey: string | null;
  fileName: string | null;
  sizeBytes: bigint | null;
  fileCount: number | null;
  error: string | null;
  expiresAt: Date;
  createdAt: Date;
  updatedAt: Date;
  storageRevision: number;
};

export const findOrCreateZipArchive = async ({
  userId,
  contentKey,
  idsJson,
  retentionDays,
  sourceSizeBytes,
}: {
  userId: string;
  contentKey: string;
  idsJson: { fileIds: string[]; folderIds: string[]; locked?: boolean };
  /** 0 keeps finished zips forever. */
  retentionDays: number;
  sourceSizeBytes: bigint;
}): Promise<{ archive: ZipArchiveRecord; created: boolean }> => {
  return getDb()
    .transaction()
    .execute(async (db) => {
      await sql`SELECT pg_advisory_xact_lock(hashtextextended(${contentKey}, 0))`.execute(
        db,
      );
      const existing = await db
        .selectFrom("ZipArchive")
        .selectAll()
        .where("contentKey", "=", contentKey)
        .executeTakeFirst();
      if (existing) {
        if (
          existing.status === ZIP_ARCHIVE_STATUS_QUEUED ||
          existing.status === ZIP_ARCHIVE_STATUS_PROCESSING ||
          (existing.status === ZIP_ARCHIVE_STATUS_READY &&
            (retentionDays === 0 || existing.expiresAt > new Date()))
        ) {
          if (existing.status === ZIP_ARCHIVE_STATUS_QUEUED) {
            await scheduleZipArchiveGenerate({
              archiveId: existing.id,
              sourceSizeBytes,
              fileCount: idsJson.fileIds.length,
              folderCount: idsJson.folderIds.length,
              transaction: db,
            });
          }
          return { archive: existing, created: false };
        }
        // Keep old downloads and journal cleanup attached to their original record.
        await db
          .updateTable("ZipArchive")
          .set({ contentKey: `${contentKey}:retired:${existing.id}` })
          .where("id", "=", existing.id)
          .returning("id")
          .executeTakeFirstOrThrow();
      }
      const archive = await db
        .insertInto("ZipArchive")
        .values({
          userId,
          contentKey,
          idsJson: toJson(idsJson),
          expiresAt: new Date(Date.now() + retentionDays * 86_400_000),
          status: ZIP_ARCHIVE_STATUS_QUEUED,
        })
        .returningAll()
        .executeTakeFirstOrThrow();
      await scheduleZipArchiveGenerate({
        archiveId: archive.id,
        sourceSizeBytes,
        fileCount: idsJson.fileIds.length,
        folderCount: idsJson.folderIds.length,
        transaction: db,
      });
      return { archive, created: true };
    });
};

export const updateZipArchiveProcessing = async (
  archiveId: string,
): Promise<void> => {
  await getDb()
    .updateTable("ZipArchive")
    .set({ status: ZIP_ARCHIVE_STATUS_PROCESSING })
    .where("id", "=", archiveId)
    .returning("id")
    .executeTakeFirstOrThrow();
};

export const updateZipArchiveFailed = async (
  archiveId: string,
  error: string,
): Promise<void> => {
  await getDb()
    .updateTable("ZipArchive")
    .set({ status: ZIP_ARCHIVE_STATUS_FAILED, error: error.slice(0, 2000) })
    .where("id", "=", archiveId)
    .returning("id")
    .executeTakeFirstOrThrow();
};

export const findZipArchiveById = async (
  archiveId: string,
): Promise<ZipArchiveRecord | null> =>
  (await getDb()
    .selectFrom("ZipArchive")
    .selectAll()
    .where("id", "=", archiveId)
    .executeTakeFirst()) ?? null;

export const findExpiredZipArchives = async (
  now = new Date(),
): Promise<ZipArchiveRecord[]> => {
  return (
    getDb()
      .selectFrom("ZipArchive")
      .selectAll()
      .where("expiresAt", "<=", now)
      // A failed zip has no file, only its record.
      .where((eb) =>
        eb.or([
          eb("storageKey", "is not", null),
          eb("status", "=", ZIP_ARCHIVE_STATUS_FAILED),
        ]),
      )
      .execute()
  );
};
