import { mkdir, statfs } from "node:fs/promises";

import { STORAGE_FULL_MESSAGE } from "@staaash/config";
import { type Db, sql } from "@staaash/db/client";
import {
  runStorageTransaction,
  waitForStorageAdmission,
  StorageAdmissionBusyError,
} from "@staaash/db/storage-transactions";

import { formatBytes } from "@/lib/format-bytes";
import { getStorageRoot } from "@/server/storage";
import {
  describeDiskMargin,
  uploadDiskMarginBytes,
} from "@/server/uploads/disk-margin";
import {
  ACTIVE_UPLOAD_SESSION_STATUSES,
  OPEN_SESSION_LIMITS,
  TERMINAL_BACKLOG_LIMITS,
  UPLOAD_SESSION_STATUS_COMMITTING,
  UPLOAD_TERMINAL_RETENTION_MS,
} from "@/server/uploads/session-state";

type UploadAdmissionErrorCode =
  | "UPLOAD_SIZE_LIMIT_EXCEEDED"
  | "RESUMABLE_USER_SESSION_LIMIT_EXCEEDED"
  | "RESUMABLE_INSTANCE_SESSION_LIMIT_EXCEEDED"
  | "RESUMABLE_USER_RESERVED_BYTES_LIMIT_EXCEEDED"
  | "RESUMABLE_INSTANCE_RESERVED_BYTES_LIMIT_EXCEEDED"
  | "UPLOAD_USER_SESSION_BACKLOG_LIMIT_EXCEEDED"
  | "UPLOAD_INSTANCE_SESSION_BACKLOG_LIMIT_EXCEEDED"
  | "USER_STORAGE_QUOTA_EXCEEDED"
  | "UPLOAD_STORAGE_CAPACITY_EXCEEDED"
  | "UPLOAD_STORAGE_CAPACITY_UNAVAILABLE"
  | "UPLOAD_ADMISSION_BUSY"
  | "UPLOAD_LINK_LIMIT_EXCEEDED";

const admissionErrorDetails: Record<
  UploadAdmissionErrorCode,
  { status: number; message: string }
> = {
  UPLOAD_SIZE_LIMIT_EXCEEDED: {
    status: 413,
    message: "This upload exceeds the configured maximum file size.",
  },
  RESUMABLE_USER_SESSION_LIMIT_EXCEEDED: {
    status: 429,
    message: "Too many active resumable uploads for this user.",
  },
  RESUMABLE_INSTANCE_SESSION_LIMIT_EXCEEDED: {
    status: 429,
    message: "This instance has reached its active resumable-upload limit.",
  },
  RESUMABLE_USER_RESERVED_BYTES_LIMIT_EXCEEDED: {
    status: 429,
    message: "This user has reached the resumable staging limit.",
  },
  RESUMABLE_INSTANCE_RESERVED_BYTES_LIMIT_EXCEEDED: {
    status: 429,
    message: "This instance has reached its resumable staging limit.",
  },
  UPLOAD_USER_SESSION_BACKLOG_LIMIT_EXCEEDED: {
    status: 503,
    message: "This user's upload-session cleanup backlog is full.",
  },
  UPLOAD_INSTANCE_SESSION_BACKLOG_LIMIT_EXCEEDED: {
    status: 503,
    message: "The upload-session cleanup backlog is full.",
  },
  USER_STORAGE_QUOTA_EXCEEDED: {
    status: 413,
    message: STORAGE_FULL_MESSAGE,
  },
  UPLOAD_STORAGE_CAPACITY_EXCEEDED: {
    status: 507,
    message: "There is not enough safe staging capacity for this upload.",
  },
  UPLOAD_STORAGE_CAPACITY_UNAVAILABLE: {
    status: 503,
    message: "Upload storage capacity could not be verified.",
  },
  UPLOAD_ADMISSION_BUSY: {
    status: 503,
    message: "Upload admission is busy. Try again shortly.",
  },
  UPLOAD_LINK_LIMIT_EXCEEDED: {
    status: 413,
    message: "This upload link has no room left for this file.",
  },
};

export class UploadAdmissionError extends Error {
  readonly code: UploadAdmissionErrorCode;
  readonly status: number;
  readonly details?: Record<string, string | number>;

  constructor(
    code: UploadAdmissionErrorCode,
    details?: Record<string, string | number>,
    message = admissionErrorDetails[code].message,
  ) {
    super(message);
    this.name = "UploadAdmissionError";
    this.code = code;
    this.status = admissionErrorDetails[code].status;
    this.details = details;
  }
}

type UploadTransactionClient = Db;

type LockedSettings = {
  id: string;
  maxUploadBytes: bigint;
  resumableMaxReservedBytesPerUser: bigint;
  resumableMaxReservedBytesInstance: bigint;
};

type LockedUser = {
  id: string;
  storageLimitBytes: bigint | null;
  committedStorageBytes: bigint | null;
};

type AdmissionStats = {
  userActiveCount: bigint;
  instanceActiveCount: bigint;
  userActiveReservedBytes: bigint;
  userStagingLiabilityBytes: bigint;
  instanceStagingLiabilityBytes: bigint;
  instanceOutstandingGrowthBytes: bigint;
  userTerminalCount: bigint;
  instanceTerminalCount: bigint;
  userCommittedBytes: bigint;
};

const toBigInt = (value: unknown): bigint => {
  if (typeof value === "bigint") return value;
  if (typeof value === "number" || typeof value === "string") {
    return BigInt(value);
  }
  if (value && typeof value === "object" && "toString" in value) {
    return BigInt(value.toString());
  }
  throw new TypeError("Expected a PostgreSQL integer aggregate.");
};

/**
 * `admitted` steps settle a session that already holds its space, such as
 * putting it back after a refused commit. Refusing them would leave the
 * session stuck, so they wait past a busy moment instead.
 */
export const runUploadTransaction = async <T>(
  callback: (tx: UploadTransactionClient) => Promise<T>,
  { admitted = false }: { admitted?: boolean } = {},
): Promise<T> => {
  try {
    return await waitForStorageAdmission(
      (deadline) => runStorageTransaction(callback, { deadline }),
      { admitted },
    );
  } catch (error) {
    if (error instanceof StorageAdmissionBusyError)
      throw new UploadAdmissionError("UPLOAD_ADMISSION_BUSY");
    throw error;
  }
};

const lockUploadCapacityRows = async (
  tx: UploadTransactionClient,
  ownerUserId: string,
) => {
  const settingsRows = (
    await sql<LockedSettings>`
    SELECT
      "id",
      "maxUploadBytes",
      "resumableMaxReservedBytesPerUser",
      "resumableMaxReservedBytesInstance"
    FROM "SystemSettings"
    WHERE "id" = 'singleton'
    FOR UPDATE NOWAIT
  `.execute(tx)
  ).rows;
  const settings = settingsRows[0];
  if (!settings) {
    throw new UploadAdmissionError("UPLOAD_ADMISSION_BUSY");
  }

  const userRows = (
    await sql<LockedUser>`
    SELECT "id", "storageLimitBytes", "committedStorageBytes"
    FROM "User"
    WHERE "id" = ${ownerUserId}
    FOR UPDATE NOWAIT
  `.execute(tx)
  ).rows;
  const user = userRows[0];
  if (!user) {
    throw new UploadAdmissionError("UPLOAD_ADMISSION_BUSY");
  }
  if (user.committedStorageBytes === null) {
    throw new UploadAdmissionError("UPLOAD_STORAGE_CAPACITY_UNAVAILABLE");
  }
  return { settings, user };
};

export const lockUserQuotaRow = async (
  tx: UploadTransactionClient,
  ownerUserId: string,
) => {
  const rows = (
    await sql<LockedUser>`
    SELECT "id", "storageLimitBytes", "committedStorageBytes"
    FROM "User"
    WHERE "id" = ${ownerUserId}
    FOR UPDATE NOWAIT
  `.execute(tx)
  ).rows;
  const user = rows[0];
  if (!user) throw new UploadAdmissionError("UPLOAD_ADMISSION_BUSY");
  if (user.committedStorageBytes === null) {
    throw new UploadAdmissionError("UPLOAD_STORAGE_CAPACITY_UNAVAILABLE");
  }
  return user;
};

const readAdmissionStats = async (
  tx: UploadTransactionClient,
  ownerUserId: string,
) => {
  const rows = (
    await sql<AdmissionStats>`
    WITH active AS MATERIALIZED (
      SELECT "ownerUserId", "totalSizeBytes", "receivedBytes", "stagingReleasedAt"
      FROM "UploadSession"
      WHERE ("status" IN ('allocating', 'created', 'receiving') AND "expiresAt" > CURRENT_TIMESTAMP)
         OR "status" = 'committing'
    ), unreleased AS MATERIALIZED (
      SELECT "ownerUserId", "totalSizeBytes" FROM "UploadSession"
      WHERE "stagingReleasedAt" IS NULL
    ), terminal AS MATERIALIZED (
      SELECT "ownerUserId" FROM "UploadSession"
      WHERE "status" IN ('completed', 'failed', 'cancelled', 'expired')
        AND ("terminalAt" IS NULL
          OR "terminalAt" <= CURRENT_TIMESTAMP - make_interval(secs => ${UPLOAD_TERMINAL_RETENTION_MS / 1000}::double precision))
      UNION ALL
      SELECT "ownerUserId" FROM "UploadSession"
      WHERE "status" IN ('allocating', 'created', 'receiving', 'committing')
        AND "expiresAt" <= CURRENT_TIMESTAMP
    )
    SELECT
      (SELECT COUNT(*) FROM active WHERE "ownerUserId" = ${ownerUserId}) AS "userActiveCount",
      (SELECT COUNT(*) FROM active) AS "instanceActiveCount",
      (SELECT COALESCE(SUM("totalSizeBytes"), 0) FROM active WHERE "ownerUserId" = ${ownerUserId})
        + (SELECT COALESCE(SUM("reservedBytes"), 0) FROM "StorageMutation"
           WHERE "ownerUserId" = ${ownerUserId} AND "reservedBytes" IS NOT NULL) AS "userActiveReservedBytes",
      (SELECT COALESCE(SUM("totalSizeBytes"), 0) FROM unreleased WHERE "ownerUserId" = ${ownerUserId}) AS "userStagingLiabilityBytes",
      (SELECT COALESCE(SUM("totalSizeBytes"), 0) FROM unreleased) AS "instanceStagingLiabilityBytes",
      (SELECT COALESCE(SUM(GREATEST("totalSizeBytes" - "receivedBytes", 0)), 0)
       FROM active WHERE "stagingReleasedAt" IS NULL) AS "instanceOutstandingGrowthBytes",
      (SELECT COUNT(*) FROM terminal WHERE "ownerUserId" = ${ownerUserId}) AS "userTerminalCount",
      (SELECT COUNT(*) FROM terminal) AS "instanceTerminalCount",
      (SELECT "committedStorageBytes" FROM "User" WHERE id = ${ownerUserId}) AS "userCommittedBytes"
  `.execute(tx)
  ).rows;
  const row = rows[0]!;
  return {
    userActiveCount: toBigInt(row.userActiveCount),
    instanceActiveCount: toBigInt(row.instanceActiveCount),
    userActiveReservedBytes: toBigInt(row.userActiveReservedBytes),
    userStagingLiabilityBytes: toBigInt(row.userStagingLiabilityBytes),
    instanceStagingLiabilityBytes: toBigInt(row.instanceStagingLiabilityBytes),
    instanceOutstandingGrowthBytes: toBigInt(
      row.instanceOutstandingGrowthBytes,
    ),
    userTerminalCount: toBigInt(row.userTerminalCount),
    instanceTerminalCount: toBigInt(row.instanceTerminalCount),
    userCommittedBytes: toBigInt(row.userCommittedBytes),
  };
};

// fallow-ignore-next-line unused-export
export const assertPhysicalHeadroom = async (
  outstandingGrowthBytes: bigint,
  requestedBytes: bigint,
) => {
  let disk;
  try {
    await mkdir(getStorageRoot(), { recursive: true });
    disk = await statfs(getStorageRoot());
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EACCES") throw error;
    throw new UploadAdmissionError("UPLOAD_STORAGE_CAPACITY_UNAVAILABLE");
  }
  const availableBytes = BigInt(disk.bavail) * BigInt(disk.bsize);
  const totalBytes = BigInt(disk.blocks) * BigInt(disk.bsize);
  const marginBytes = uploadDiskMarginBytes(totalBytes);
  const projectedFreeBytes =
    availableBytes - outstandingGrowthBytes - requestedBytes;
  if (projectedFreeBytes < marginBytes) {
    const shortfallBytes = marginBytes - projectedFreeBytes;
    throw new UploadAdmissionError(
      "UPLOAD_STORAGE_CAPACITY_EXCEEDED",
      {
        freeBytes: Number(availableBytes),
        marginBytes: Number(marginBytes),
        shortfallBytes: Number(shortfallBytes),
      },
      `Not enough free disk space for this upload. Staaash keeps ${describeDiskMargin(marginBytes)} free, and only ${formatBytes(availableBytes)} is free${
        outstandingGrowthBytes > 0n
          ? `, with ${formatBytes(outstandingGrowthBytes)} still to arrive from uploads in progress`
          : ""
      }. Free at least ${formatBytes(shortfallBytes)} more to upload this file.`,
    );
  }
};

export const uploadSizeLimitError = (maxUploadBytes: bigint) =>
  new UploadAdmissionError(
    "UPLOAD_SIZE_LIMIT_EXCEEDED",
    { maxUploadBytes: maxUploadBytes.toString() },
    `This file exceeds the server's ${formatBytes(maxUploadBytes)} upload limit.`,
  );

const assertUploadSizeAllowed = (
  settings: LockedSettings,
  requestedBytes: bigint,
) => {
  if (requestedBytes > settings.maxUploadBytes) {
    throw uploadSizeLimitError(settings.maxUploadBytes);
  }
};

const assertActiveSessionCapacity = (stats: AdmissionStats) => {
  if (stats.userActiveCount >= BigInt(OPEN_SESSION_LIMITS.perUser)) {
    throw new UploadAdmissionError("RESUMABLE_USER_SESSION_LIMIT_EXCEEDED");
  }
  if (stats.instanceActiveCount >= BigInt(OPEN_SESSION_LIMITS.instance)) {
    throw new UploadAdmissionError("RESUMABLE_INSTANCE_SESSION_LIMIT_EXCEEDED");
  }
};

const assertTerminalBacklogCapacity = (stats: AdmissionStats) => {
  if (stats.userTerminalCount >= BigInt(TERMINAL_BACKLOG_LIMITS.perUser)) {
    throw new UploadAdmissionError(
      "UPLOAD_USER_SESSION_BACKLOG_LIMIT_EXCEEDED",
      {
        current: Number(stats.userTerminalCount),
        limit: TERMINAL_BACKLOG_LIMITS.perUser,
      },
    );
  }
  if (stats.instanceTerminalCount >= BigInt(TERMINAL_BACKLOG_LIMITS.instance)) {
    throw new UploadAdmissionError(
      "UPLOAD_INSTANCE_SESSION_BACKLOG_LIMIT_EXCEEDED",
      {
        current: Number(stats.instanceTerminalCount),
        limit: TERMINAL_BACKLOG_LIMITS.instance,
      },
    );
  }
};

const assertStagingCapacity = (
  settings: LockedSettings,
  stats: AdmissionStats,
  requestedBytes: bigint,
) => {
  if (
    stats.userStagingLiabilityBytes + requestedBytes >
    settings.resumableMaxReservedBytesPerUser
  ) {
    throw new UploadAdmissionError(
      "RESUMABLE_USER_RESERVED_BYTES_LIMIT_EXCEEDED",
    );
  }
  if (
    stats.instanceStagingLiabilityBytes + requestedBytes >
    settings.resumableMaxReservedBytesInstance
  ) {
    throw new UploadAdmissionError(
      "RESUMABLE_INSTANCE_RESERVED_BYTES_LIMIT_EXCEEDED",
    );
  }
};

const assertUserQuotaCapacity = (
  user: LockedUser,
  stats: AdmissionStats,
  requestedBytes: bigint,
) => {
  if (
    user.storageLimitBytes !== null &&
    user.storageLimitBytes > 0n &&
    stats.userCommittedBytes + stats.userActiveReservedBytes + requestedBytes >
      user.storageLimitBytes
  ) {
    throw new UploadAdmissionError("USER_STORAGE_QUOTA_EXCEEDED");
  }
};

const assertAdmissionAllowed = async ({
  settings,
  user,
  stats,
  requestedBytes,
}: {
  settings: LockedSettings;
  user: LockedUser;
  stats: AdmissionStats;
  requestedBytes: bigint;
}) => {
  assertUploadSizeAllowed(settings, requestedBytes);
  assertActiveSessionCapacity(stats);
  assertTerminalBacklogCapacity(stats);
  assertStagingCapacity(settings, stats, requestedBytes);
  assertUserQuotaCapacity(user, stats, requestedBytes);
  await assertPhysicalHeadroom(
    stats.instanceOutstandingGrowthBytes,
    requestedBytes,
  );
};

// The same rule as the reserved bytes in readAdmissionStats.
const holdsSpace = ({
  status,
  expiresAt,
}: {
  status: string;
  expiresAt: Date;
}) =>
  status === UPLOAD_SESSION_STATUS_COMMITTING ||
  ((ACTIVE_UPLOAD_SESSION_STATUSES as readonly string[]).includes(status) &&
    expiresAt > new Date());

export const reserveResumableSession = async ({
  id,
  ownerUserId,
  folderId,
  originalName,
  mimeType,
  totalSizeBytes,
  expectedChecksum,
  protocolVersion,
  chunkSizeBytes,
  tmpPath,
  conflictStrategy,
  clientModifiedAt = null,
  expiresAt,
  shareLinkId = null,
  idempotencyKey = null,
  requestHash = null,
}: {
  shareLinkId?: string | null;
  idempotencyKey?: string | null;
  requestHash?: string | null;
  id: string;
  ownerUserId: string;
  folderId: string | null;
  originalName: string;
  mimeType: string;
  totalSizeBytes: number;
  expectedChecksum: string | null;
  protocolVersion: number;
  chunkSizeBytes: number | null;
  tmpPath: string;
  conflictStrategy: string;
  clientModifiedAt?: Date | null;
  expiresAt: Date;
}) =>
  runUploadTransaction(async (tx) => {
    const { settings, user } = await lockUploadCapacityRows(tx, ownerUserId);
    // The owner's row lock orders this against a retry of the same start, so
    // a retry finds the first session instead of reserving the space twice.
    const earlier = idempotencyKey
      ? await tx
          .selectFrom("UploadSession")
          .selectAll()
          .where("ownerUserId", "=", ownerUserId)
          .where("idempotencyKey", "=", idempotencyKey)
          .executeTakeFirst()
      : null;
    if (earlier && holdsSpace(earlier)) return earlier;
    // An ended session holds no space, so a retry after it ended starts anew.
    if (earlier) {
      await tx
        .updateTable("UploadSession")
        .set({ idempotencyKey: null })
        .where("id", "=", earlier.id)
        .returning("id")
        .executeTakeFirstOrThrow();
    }
    const stats = await readAdmissionStats(tx, ownerUserId);
    await assertAdmissionAllowed({
      settings,
      user,
      stats,
      requestedBytes: BigInt(totalSizeBytes),
    });
    if (shareLinkId) {
      await assertUploadLinkRoom(tx, shareLinkId, BigInt(totalSizeBytes));
    }
    return tx
      .insertInto("UploadSession")
      .values({
        id,
        ownerUserId,
        folderId,
        originalName,
        mimeType,
        totalSizeBytes: BigInt(totalSizeBytes),
        expectedChecksum,
        protocolVersion,
        chunkSizeBytes: chunkSizeBytes === null ? null : BigInt(chunkSizeBytes),
        tmpPath,
        conflictStrategy,
        clientModifiedAt,
        status: "allocating",
        expiresAt,
        shareLinkId,
        idempotencyKey,
        requestHash,
      })
      .returningAll()
      .executeTakeFirstOrThrow();
  });

// Received files plus uploads still on their way must fit the link's cap.
// The link row lock orders this against the trigger that counts a commit.
const assertUploadLinkRoom = async (
  tx: UploadTransactionClient,
  shareLinkId: string,
  requestedBytes: bigint,
) => {
  const [link] = (
    await sql<{ uploadLimitBytes: bigint | null; usedBytes: bigint }>`
    SELECT "uploadLimitBytes", "receivedBytes" + (
      SELECT COALESCE(SUM("totalSizeBytes"), 0) FROM "UploadSession"
      WHERE "shareLinkId" = ${shareLinkId}
        AND (("status" IN ('allocating', 'created', 'receiving') AND "expiresAt" > CURRENT_TIMESTAMP)
             OR "status" = 'committing')
    ) AS "usedBytes"
    FROM "ShareLink" WHERE "id" = ${shareLinkId}
    FOR UPDATE
  `.execute(tx)
  ).rows;
  if (!link) throw new UploadAdmissionError("UPLOAD_LINK_LIMIT_EXCEEDED");
  if (
    link.uploadLimitBytes !== null &&
    toBigInt(link.usedBytes) + requestedBytes > toBigInt(link.uploadLimitBytes)
  ) {
    throw new UploadAdmissionError("UPLOAD_LINK_LIMIT_EXCEEDED");
  }
};

export const getQuotaUsageInTransaction = async (
  tx: UploadTransactionClient,
  ownerUserId: string,
) => {
  const rows = (
    await sql<{ committedBytes: bigint | null; reservedBytes: bigint }>`
    SELECT
      (
        SELECT "committedStorageBytes" FROM "User" WHERE id = ${ownerUserId}
      ) AS "committedBytes",
      (SELECT COALESCE(SUM("totalSizeBytes"), 0) FROM "UploadSession"
       WHERE "ownerUserId" = ${ownerUserId}
         AND (("status" IN ('allocating', 'created', 'receiving') AND "expiresAt" > CURRENT_TIMESTAMP)
              OR "status" = 'committing')) + (
        SELECT COALESCE(SUM("reservedBytes"), 0)
        FROM "StorageMutation"
        WHERE "ownerUserId" = ${ownerUserId}
          AND "reservedBytes" IS NOT NULL
      ) AS "reservedBytes"
  `.execute(tx)
  ).rows;
  const row = rows[0]!;
  if (row.committedBytes === null) {
    throw new UploadAdmissionError("UPLOAD_STORAGE_CAPACITY_UNAVAILABLE");
  }
  return {
    committedBytes: toBigInt(row.committedBytes),
    reservedBytes: toBigInt(row.reservedBytes),
  };
};
