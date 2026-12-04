import { statfs } from "node:fs/promises";

import { getPrisma, Prisma } from "@staaash/db/client";
import { fileMimeTypeSql } from "./file-types";

import { FilesError } from "@/server/files/errors";
import { getStorageRoot } from "@/server/storage";
import {
  getQuotaUsageInTransaction,
  lockUserQuotaRow,
  runUploadTransaction,
  UploadAdmissionError,
} from "@/server/uploads/admission";

export type UserStorageUsage = {
  committedBytes: bigint;
  reservedBytes: bigint;
  usedBytes: bigint;
};

export const getUserStorageUsed = async (
  userId: string,
): Promise<UserStorageUsage> => {
  const client = getPrisma();
  const [committed, reserved, mutationReserved] = await Promise.all([
    client.user.findUnique({
      where: { id: userId },
      select: { committedStorageBytes: true },
    }),
    client.uploadSession.aggregate({
      where: {
        ownerUserId: userId,
        OR: [
          {
            status: { in: ["allocating", "created", "receiving"] },
            expiresAt: { gt: new Date() },
          },
          { status: "committing" },
        ],
      },
      _sum: { totalSizeBytes: true },
    }),
    client.storageMutation.aggregate({
      where: { ownerUserId: userId, reservedBytes: { not: null } },
      _sum: { reservedBytes: true },
    }),
  ]);
  if (committed?.committedStorageBytes === null) {
    throw new UploadAdmissionError("UPLOAD_STORAGE_CAPACITY_UNAVAILABLE");
  }
  const usage = {
    committedBytes: committed?.committedStorageBytes ?? 0n,
    reservedBytes:
      (reserved._sum.totalSizeBytes ?? 0n) +
      (mutationReserved._sum.reservedBytes ?? 0n),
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
  const client = getPrisma();
  const user = await client.user.findUnique({
    where: { id: userId },
    select: { storageLimitBytes: true },
  });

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
  callback: (tx: Prisma.TransactionClient) => Promise<T>;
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

export type DiskInfo = {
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

/** What one person stores, split the way Settings → Storage shows it. */
export const getStorageBreakdown = async (
  userId: string,
): Promise<StorageBreakdown> => {
  const client = getPrisma();
  const now = new Date();
  const [usage, user, kinds, trash, versions, shares, passwordShares] =
    await Promise.all([
      getUserStorageUsed(userId),
      client.user.findUnique({
        where: { id: userId },
        select: { storageLimitBytes: true },
      }),
      client.$queryRaw<Array<{ kind: string; bytes: bigint }>>`
      SELECT CASE
          WHEN mime LIKE 'image/%' THEN 'photos'
          WHEN mime LIKE 'video/%' THEN 'videos'
          WHEN mime LIKE 'audio/%' THEN 'audio'
          ELSE 'documents'
        END AS kind,
        COALESCE(SUM("sizeBytes"), 0)::bigint AS bytes
      FROM (
        SELECT "sizeBytes", ${fileMimeTypeSql(Prisma.sql`"mimeType"`, Prisma.sql`"originalName"`)} AS mime
        FROM "File" WHERE "ownerUserId" = ${userId} AND "deletedAt" IS NULL
      ) files
      GROUP BY 1`,
      client.file.aggregate({
        where: { ownerUserId: userId, deletedAt: { not: null } },
        _sum: { sizeBytes: true },
        _count: true,
      }),
      client.fileVersion.aggregate({
        where: { ownerUserId: userId },
        _sum: { sizeBytes: true },
        _count: true,
      }),
      client.shareLink.count({
        where: {
          createdByUserId: userId,
          revokedAt: null,
          expiresAt: { gt: now },
        },
      }),
      client.shareLink.count({
        where: {
          createdByUserId: userId,
          revokedAt: null,
          expiresAt: { gt: now },
          passwordHash: { not: null },
        },
      }),
    ]);
  const byKind = {
    photos: 0,
    videos: 0,
    audio: 0,
    documents: 0,
    trash: 0,
    versions: Number(versions._sum.sizeBytes ?? 0n),
  };
  for (const row of kinds) {
    byKind[row.kind as keyof typeof byKind] = Number(row.bytes);
  }
  byKind.trash = Number(trash._sum.sizeBytes ?? 0n);
  return {
    usedBytes: Number(usage.usedBytes),
    limitBytes:
      user?.storageLimitBytes && user.storageLimitBytes > 0n
        ? Number(user.storageLimitBytes)
        : null,
    byKind,
    trashItems: trash._count,
    versionCount: versions._count,
    activeShares: shares,
    passwordShares,
  };
};
