import { getDb, sql } from "./client";
import type { BackgroundJobRecord } from "./jobs";

export type AdminUserStorageRow = {
  userId: string;
  email: string;
  storageId: string;
  displayName: string | null;
  isOwner: boolean;
  isAdmin: boolean;
  createdAt: Date;
  retainedFileCount: number;
  retainedFolderCount: number;
  retainedBytes: bigint;
  lastContentActivityAt: Date | null;
};

export type AdminStorageUsageSummary = {
  totalUsers: number;
  retainedFileCount: number;
  retainedFolderCount: number;
  retainedBytes: bigint;
  rows: AdminUserStorageRow[];
};

const buildStorageActivityTimestamp = (
  fileUpdatedAt: Date | null,
  folderUpdatedAt: Date | null,
) => {
  if (fileUpdatedAt && folderUpdatedAt) {
    return fileUpdatedAt > folderUpdatedAt ? fileUpdatedAt : folderUpdatedAt;
  }

  return fileUpdatedAt ?? folderUpdatedAt ?? null;
};

export const getAdminStorageUsageSummary =
  async (): Promise<AdminStorageUsageSummary> => {
    const db = getDb();

    const [users, fileGroups, versionGroups, folderGroups] = await Promise.all([
      db
        .selectFrom("User")
        .select([
          "id",
          "email",
          "storageId",
          "displayName",
          "isOwner",
          "isAdmin",
          "createdAt",
        ])
        .orderBy("createdAt")
        .execute(),
      db
        .selectFrom("File")
        .select((eb) => [
          "ownerUserId",
          eb.fn.countAll().as("files"),
          sql<bigint>`sum("sizeBytes")::bigint`.as("bytes"),
          eb.fn.max("updatedAt").as("lastUpdatedAt"),
        ])
        .groupBy("ownerUserId")
        .execute(),
      db
        .selectFrom("FileVersion")
        .select([
          "ownerUserId",
          sql<bigint>`sum("sizeBytes")::bigint`.as("bytes"),
        ])
        .groupBy("ownerUserId")
        .execute(),
      db
        .selectFrom("Folder")
        .select((eb) => [
          "ownerUserId",
          eb.fn.countAll().as("folders"),
          eb.fn.max("modifiedAt").as("lastModifiedAt"),
        ])
        .where("isFilesRoot", "=", false)
        .groupBy("ownerUserId")
        .execute(),
    ]);

    const fileUsageByOwner = new Map(
      fileGroups.map((group) => [group.ownerUserId, group] as const),
    );
    const versionBytesByOwner = new Map(
      versionGroups.map((group) => [group.ownerUserId, group.bytes] as const),
    );
    const folderUsageByOwner = new Map(
      folderGroups.map((group) => [group.ownerUserId, group] as const),
    );

    const rows = users.map((user) => {
      const fileUsage = fileUsageByOwner.get(user.id);
      const folderUsage = folderUsageByOwner.get(user.id);

      return {
        userId: user.id,
        email: user.email,
        storageId: user.storageId,
        displayName: user.displayName,
        isOwner: user.isOwner,
        isAdmin: user.isAdmin,
        createdAt: user.createdAt,
        retainedFileCount: Number(fileUsage?.files ?? 0),
        retainedFolderCount: Number(folderUsage?.folders ?? 0),
        retainedBytes:
          (fileUsage?.bytes ?? 0n) + (versionBytesByOwner.get(user.id) ?? 0n),
        lastContentActivityAt: buildStorageActivityTimestamp(
          fileUsage?.lastUpdatedAt ?? null,
          folderUsage?.lastModifiedAt ?? null,
        ),
      } satisfies AdminUserStorageRow;
    });

    return {
      totalUsers: rows.length,
      retainedFileCount: rows.reduce(
        (total, row) => total + row.retainedFileCount,
        0,
      ),
      retainedFolderCount: rows.reduce(
        (total, row) => total + row.retainedFolderCount,
        0,
      ),
      retainedBytes: rows.reduce((total, row) => total + row.retainedBytes, 0n),
      rows,
    };
  };

/** One kind's newest runs, newest first. */
export const listAdminBackgroundJobs = async ({
  kind,
  statuses,
  limit,
}: {
  kind: string;
  statuses?: BackgroundJobRecord["status"][];
  limit: number;
}): Promise<BackgroundJobRecord[]> => {
  const jobs = getDb().selectFrom("BackgroundJob").where("kind", "=", kind);
  return (statuses ? jobs.where("status", "in", statuses) : jobs)
    .selectAll()
    .orderBy("updatedAt", "desc")
    .orderBy("id", "desc")
    .limit(limit)
    .execute();
};
