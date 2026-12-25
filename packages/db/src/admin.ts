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

export type AdminBackgroundJobListFilters = {
  status?:
    | BackgroundJobRecord["status"]
    | BackgroundJobRecord["status"][]
    | null;
  kind?: string | null;
  limit?: number;
  cursor?: string | null;
  page?: number | null;
};

export type AdminBackgroundJobStatusCounts = Record<
  BackgroundJobRecord["status"],
  number
> & {
  total: number;
};

export type AdminBackgroundJobListResult = {
  items: BackgroundJobRecord[];
  nextCursor: string | null;
  page: number;
  pageCount: number;
  pageSize: number;
  totalCount: number;
  hasNextPage: boolean;
  hasPreviousPage: boolean;
  availableKinds: string[];
  statusCounts: AdminBackgroundJobStatusCounts;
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

const normalizeJobListLimit = (value: number | undefined) => {
  if (!value) {
    return 25;
  }

  return Math.min(Math.max(value, 1), 100);
};

const normalizeJobListPage = (value: number | null | undefined) => {
  if (!value) {
    return 1;
  }

  return Math.max(value, 1);
};

const selectJobs = ({
  status,
  kind,
}: Pick<AdminBackgroundJobListFilters, "status" | "kind">) => {
  const statuses = [status ?? []].flat();
  let jobs = getDb().selectFrom("BackgroundJob");
  if (statuses.length > 0) jobs = jobs.where("status", "in", statuses);
  if (kind) jobs = jobs.where("kind", "=", kind);
  return jobs;
};

export const listAdminBackgroundJobs = async (
  filters: AdminBackgroundJobListFilters = {},
): Promise<AdminBackgroundJobListResult> => {
  const db = getDb();
  const limit = normalizeJobListLimit(filters.limit);
  const requestedPage = normalizeJobListPage(filters.page);

  const [kindRows, statusGroups, counted] = await Promise.all([
    db
      .selectFrom("BackgroundJob")
      .select("kind")
      .distinct()
      .orderBy("kind")
      .execute(),
    db
      .selectFrom("BackgroundJob")
      .select((eb) => ["status", eb.fn.countAll().as("jobs")])
      .groupBy("status")
      .execute(),
    selectJobs(filters)
      .select((eb) => eb.fn.countAll().as("jobs"))
      .executeTakeFirstOrThrow(),
  ]);

  const totalCount = Number(counted.jobs);
  const pageCount = Math.ceil(totalCount / limit);
  const page = filters.cursor
    ? requestedPage
    : Math.min(requestedPage, Math.max(pageCount, 1));
  const newest = selectJobs(filters)
    .selectAll()
    .orderBy("updatedAt", "desc")
    .orderBy("id", "desc");
  const items = await (
    filters.cursor
      ? newest
          .where(
            sql<boolean>`("updatedAt", id) < (SELECT "updatedAt", id FROM "BackgroundJob" WHERE id = ${filters.cursor})`,
          )
          .limit(limit + 1)
      : newest.limit(limit).offset((page - 1) * limit)
  ).execute();

  const pageItems = filters.cursor ? items.slice(0, limit) : items;
  const hasPreviousPage = filters.cursor ? false : page > 1;
  const hasNextPage = filters.cursor ? items.length > limit : page < pageCount;
  const nextCursor =
    hasNextPage && pageItems.length > 0
      ? pageItems[pageItems.length - 1]!.id
      : null;

  const statusCounts: AdminBackgroundJobStatusCounts = {
    queued: 0,
    running: 0,
    succeeded: 0,
    failed: 0,
    dead: 0,
    cancelled: 0,
    total: 0,
  };

  for (const { status, jobs } of statusGroups) {
    statusCounts[status] = Number(jobs);
    statusCounts.total += Number(jobs);
  }

  return {
    items: pageItems,
    nextCursor,
    page,
    pageCount,
    pageSize: limit,
    totalCount,
    hasNextPage,
    hasPreviousPage,
    availableKinds: kindRows.map((row) => row.kind),
    statusCounts,
  };
};

export const listAdminBackgroundJobItems = async (
  filters: Pick<
    AdminBackgroundJobListFilters,
    "kind" | "status" | "limit"
  > = {},
): Promise<BackgroundJobRecord[]> =>
  selectJobs(filters)
    .selectAll()
    .orderBy("updatedAt", "desc")
    .orderBy("id", "desc")
    .limit(normalizeJobListLimit(filters.limit))
    .execute();
