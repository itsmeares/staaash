import { statfs } from "node:fs/promises";

import { type Db, getDb, sql } from "@staaash/db/client";
import { fileMimeTypeSql } from "./file-types";

import { FilesError } from "@/server/files/errors";
import { getStorageRoot } from "@/server/storage";
import {
  getQuotaUsageInTransaction,
  lockUserQuotaRow,
  runUploadTransaction,
  UploadAdmissionError,
} from "@/server/uploads/admission";

type UserStorageUsage = {
  committedBytes: bigint;
  reservedBytes: bigint;
  usedBytes: bigint;
};

export const getUserStorageUsed = async (
  userId: string,
): Promise<UserStorageUsage> => {
  const client = getDb();
  const [committed, reserved, mutationReserved] = await Promise.all([
    client
      .selectFrom("User")
      .select("committedStorageBytes")
      .where("id", "=", userId)
      .executeTakeFirst(),
    client
      .selectFrom("UploadSession")
      .select(sql<bigint | null>`sum("totalSizeBytes")::bigint`.as("bytes"))
      .where("ownerUserId", "=", userId)
      .where((eb) =>
        eb.or([
          eb.and([
            eb("status", "in", ["allocating", "created", "receiving"]),
            eb("expiresAt", ">", new Date()),
          ]),
          eb("status", "=", "committing"),
        ]),
      )
      .executeTakeFirstOrThrow(),
    client
      .selectFrom("StorageMutation")
      .select(sql<bigint | null>`sum("reservedBytes")::bigint`.as("bytes"))
      .where("ownerUserId", "=", userId)
      .where("reservedBytes", "is not", null)
      .executeTakeFirstOrThrow(),
  ]);
  if (committed?.committedStorageBytes === null) {
    throw new UploadAdmissionError("UPLOAD_STORAGE_CAPACITY_UNAVAILABLE");
  }
  const usage = {
    committedBytes: committed?.committedStorageBytes ?? 0n,
    reservedBytes: (reserved.bytes ?? 0n) + (mutationReserved.bytes ?? 0n),
  };
  return {
    ...usage,
    usedBytes: usage.committedBytes + usage.reservedBytes,
  };
};

export const assertUserStorageQuotaAvailable = async (
  userId: string,
  additionalBytes: bigint,
) => {
  const client = getDb();
  const user = await client
    .selectFrom("User")
    .select("storageLimitBytes")
    .where("id", "=", userId)
    .executeTakeFirst();

  if (!user?.storageLimitBytes || user.storageLimitBytes <= 0n) return;

  const { usedBytes } = await getUserStorageUsed(userId);
  if (usedBytes + additionalBytes > user.storageLimitBytes) {
    throw new FilesError("USER_STORAGE_QUOTA_EXCEEDED");
  }
};

export const withUserQuotaWrite = async <T>({
  ownerUserId,
  additionalBytes,
  callback,
}: {
  ownerUserId: string;
  additionalBytes: bigint;
  callback: (tx: Db) => Promise<T>;
}) =>
  runUploadTransaction(async (tx) => {
    const user = await lockUserQuotaRow(tx, ownerUserId);
    if (user.storageLimitBytes !== null && user.storageLimitBytes > 0n) {
      const usage = await getQuotaUsageInTransaction(tx, ownerUserId);
      if (
        usage.committedBytes + usage.reservedBytes + additionalBytes >
        user.storageLimitBytes
      ) {
        throw new FilesError("USER_STORAGE_QUOTA_EXCEEDED");
      }
    }
    return callback(tx);
  });

type DiskInfo = {
  capacityBytes: bigint;
  usedBytes: bigint;
};

export const getInstanceDiskInfo = async (): Promise<DiskInfo | null> => {
  try {
    // The files volume, which may be its own mount, not the app directory.
    const s = await statfs(getStorageRoot());
    const capacity = BigInt(s.blocks) * BigInt(s.bsize);
    // bavail, not bfree: the same free space the upload check and the health
    // warning use, without blocks reserved for root.
    const free = BigInt(s.bavail) * BigInt(s.bsize);
    return { capacityBytes: capacity, usedBytes: capacity - free };
  } catch {
    return null;
  }
};

export type StorageBreakdown = {
  usedBytes: number;
  limitBytes: number | null;
  byKind: Record<
    "photos" | "videos" | "audio" | "documents" | "trash" | "versions",
    number
  >;
  trashItems: number;
  versionCount: number;
  activeShares: number;
  passwordShares: number;
};

const totalBytes = sql<bigint>`COALESCE(sum("sizeBytes"), 0)::bigint`.as(
  "bytes",
);

/** What one person stores, split the way Settings → Storage shows it. */
export const getStorageBreakdown = async (
  userId: string,
): Promise<StorageBreakdown> => {
  const client = getDb();
  const [usage, user, kinds, trash, versions, shares] = await Promise.all([
    getUserStorageUsed(userId),
    client
      .selectFrom("User")
      .select("storageLimitBytes")
      .where("id", "=", userId)
      .executeTakeFirst(),
    sql<{ kind: string; bytes: bigint }>`
      SELECT CASE
          WHEN mime LIKE 'image/%' THEN 'photos'
          WHEN mime LIKE 'video/%' THEN 'videos'
          WHEN mime LIKE 'audio/%' THEN 'audio'
          ELSE 'documents'
        END AS kind,
        COALESCE(SUM("sizeBytes"), 0)::bigint AS bytes
      FROM (
        SELECT "sizeBytes", ${fileMimeTypeSql(sql`"mimeType"`, sql`"originalName"`)} AS mime
        FROM "File" WHERE "ownerUserId" = ${userId} AND "deletedAt" IS NULL
      ) files
      GROUP BY 1`
      .execute(client)
      .then((result) => result.rows),
    client
      .selectFrom("File")
      .select((eb) => [totalBytes, eb.fn.countAll().as("count")])
      .where("ownerUserId", "=", userId)
      .where("deletedAt", "is not", null)
      .executeTakeFirstOrThrow(),
    client
      .selectFrom("FileVersion")
      .select((eb) => [totalBytes, eb.fn.countAll().as("count")])
      .where("ownerUserId", "=", userId)
      .executeTakeFirstOrThrow(),
    client
      .selectFrom("ShareLink")
      .select((eb) => [
        eb.fn.countAll().as("active"),
        eb.fn.count("passwordHash").as("withPassword"),
      ])
      .where("createdByUserId", "=", userId)
      .where("revokedAt", "is", null)
      .where("expiresAt", ">", new Date())
      .executeTakeFirstOrThrow(),
  ]);
  const byKind = {
    photos: 0,
    videos: 0,
    audio: 0,
    documents: 0,
    trash: 0,
    versions: Number(versions.bytes),
  };
  for (const row of kinds) {
    byKind[row.kind as keyof typeof byKind] = Number(row.bytes);
  }
  byKind.trash = Number(trash.bytes);
  return {
    usedBytes: Number(usage.usedBytes),
    limitBytes:
      user?.storageLimitBytes && user.storageLimitBytes > 0n
        ? Number(user.storageLimitBytes)
        : null,
    byKind,
    trashItems: Number(trash.count),
    versionCount: Number(versions.count),
    activeShares: Number(shares.active),
    passwordShares: Number(shares.withPassword),
  };
};
