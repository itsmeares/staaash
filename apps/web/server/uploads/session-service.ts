import { resolveUploadMimeType } from "@staaash/config/media-types";
import { randomUUID } from "node:crypto";
import { access, mkdir, open, rm } from "node:fs/promises";
import path from "node:path";

import {
  type Db,
  getDb,
  getUploadPostgresPool,
  type PostgresPoolClient,
  sql,
} from "@staaash/db/client";
import { syncDirectory } from "@staaash/db/storage-mutation-executor";
import {
  hashStorageMutationRequest,
  StorageMutationConflictError,
} from "@staaash/db/storage-mutations";

import { getTmpUploadPath } from "@/server/storage";
import { normalizeFileName } from "@/server/files/storage-layout";
import {
  reserveResumableSession,
  runUploadTransaction,
  UploadAdmissionError,
} from "@/server/uploads/admission";
import {
  RECEIVABLE_UPLOAD_SESSION_STATUSES,
  UPLOAD_COMMIT_HEARTBEAT_MS,
  UPLOAD_ALLOCATION_LEASE_MS,
  UPLOAD_SESSION_STATUS_ALLOCATING,
  UPLOAD_SESSION_STATUS_CANCELLED,
  UPLOAD_SESSION_STATUS_COMMITTING,
  UPLOAD_SESSION_STATUS_COMPLETED,
  UPLOAD_SESSION_STATUS_CREATED,
  UPLOAD_SESSION_STATUS_FAILED,
  UPLOAD_SESSION_STATUS_RECEIVING,
  UPLOAD_SESSION_TTL_MS,
} from "@/server/uploads/session-state";
import { forgetRollingChecksum } from "@/server/uploads/rolling-checksum";

const CURRENT_UPLOAD_PROTOCOL_VERSION = 2;
// Each piece ends with a disk flush. Bigger pieces mean fewer flushes, which
// keeps uploads faster on drives that slow down under many flushes.
export const DEFAULT_RESUMABLE_CHUNK_SIZE = 32 * 1024 * 1024;

type CompletedUploadChunk = {
  chunkIndex: number;
  startByte: number;
  endByte: number;
  sizeBytes: number;
};

export type ResumableSession = {
  id: string;
  ownerUserId: string;
  folderId: string | null;
  originalName: string;
  mimeType: string;
  totalSizeBytes: number;
  receivedBytes: number;
  expectedChecksum: string | null;
  protocolVersion: number;
  chunkSizeBytes: number | null;
  tmpPath: string;
  conflictStrategy: string;
  clientModifiedAt?: Date | null;
  status: string;
  expiresAt: Date;
  createdAt: Date;
  /** Set when a visitor sends the file through an upload link. */
  shareLinkId?: string | null;
  completedChunks: CompletedUploadChunk[];
};

const toSession = (row: {
  id: string;
  ownerUserId: string;
  folderId: string | null;
  originalName: string;
  mimeType: string;
  totalSizeBytes: bigint;
  receivedBytes: bigint;
  expectedChecksum: string | null;
  protocolVersion: number;
  chunkSizeBytes: bigint | null;
  tmpPath: string;
  conflictStrategy: string;
  clientModifiedAt: Date | null;
  status: string;
  expiresAt: Date;
  terminalAt: Date | null;
  stagingReleasedAt: Date | null;
  committedFileId: string | null;
  createdAt: Date;
  shareLinkId: string | null;
  chunks?: Array<{
    chunkIndex: number;
    startByte: bigint;
    endByte: bigint;
    sizeBytes: bigint;
  }>;
}): ResumableSession => {
  const { chunks = [], ...session } = row;
  return {
    ...session,
    totalSizeBytes: Number(session.totalSizeBytes),
    receivedBytes: Number(session.receivedBytes),
    chunkSizeBytes:
      session.chunkSizeBytes === null ? null : Number(session.chunkSizeBytes),
    completedChunks: chunks.map((chunk) => ({
      chunkIndex: chunk.chunkIndex,
      startByte: Number(chunk.startByte),
      endByte: Number(chunk.endByte),
      sizeBytes: Number(chunk.sizeBytes),
    })),
  };
};

const pathIsAbsent = async (targetPath: string) => {
  try {
    await access(targetPath);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT";
  }
};

const stagingPathIsSafe = (targetPath: string) => {
  const tmpRoot = path.dirname(getTmpUploadPath("path-check"));
  const relative = path.relative(tmpRoot, path.resolve(targetPath));
  return (
    relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative)
  );
};

const recordCleanupFailure = async (id: string, error: unknown) => {
  const message =
    error instanceof Error ? error.message.slice(0, 2_000) : "Unknown error.";
  await getDb()
    .updateTable("UploadSession")
    .set((eb) => ({
      cleanupAttemptCount: eb("cleanupAttemptCount", "+", 1),
      cleanupLastAttemptAt: new Date(),
      cleanupLastError: message,
    }))
    .where("id", "=", id)
    .where("stagingReleasedAt", "is", null)
    .execute()
    .catch(() => undefined);
};

const allocateEmptyStagingFile = async (tmpPath: string) => {
  await mkdir(path.dirname(tmpPath), { recursive: true });
  const handle = await open(tmpPath, "wx");
  await handle.close();
  // Chunks flush their bytes; the journal also needs the entry itself.
  await syncDirectory(path.dirname(tmpPath));
};

const markResumableStagingReleased = async (id: string, now = new Date()) => {
  await getDb()
    .updateTable("UploadSession")
    .set({
      stagingReleasedAt: now,
      cleanupLastAttemptAt: now,
      cleanupLastError: null,
    })
    .where("id", "=", id)
    .where("stagingReleasedAt", "is", null)
    .execute();
};

const cleanupResumableSessionStaging = async ({
  id,
  tmpPath,
}: {
  id: string;
  tmpPath: string;
}) => {
  try {
    if (!stagingPathIsSafe(tmpPath)) {
      throw new Error("Session staging path is outside the temporary root.");
    }
    await rm(tmpPath, { force: true });
    if (!(await pathIsAbsent(tmpPath))) {
      throw new Error("Staging path still exists after deletion.");
    }
    await markResumableStagingReleased(id);
    return true;
  } catch (error) {
    await recordCleanupFailure(id, error);
    return false;
  }
};

const activateResumableSession = async ({
  id,
  ownerUserId,
  now,
}: {
  id: string;
  ownerUserId: string;
  now: Date;
}) => {
  const db = getDb();
  const expiresAt = new Date(now.getTime() + UPLOAD_SESSION_TTL_MS);
  const updated = await db
    .updateTable("UploadSession")
    .set({ status: UPLOAD_SESSION_STATUS_CREATED, expiresAt })
    .where("id", "=", id)
    .where("ownerUserId", "=", ownerUserId)
    .where("status", "=", "allocating")
    .executeTakeFirst();
  if (updated.numUpdatedRows !== 1n) {
    throw new Error("Upload reservation is no longer allocatable.");
  }
  const row = await db
    .selectFrom("UploadSession")
    .selectAll()
    .where("id", "=", id)
    .executeTakeFirstOrThrow();
  return toSession(row);
};

const recoverFailedResumableAllocation = async ({
  id,
  ownerUserId,
  tmpPath,
}: {
  id: string;
  ownerUserId: string;
  tmpPath: string;
}) => {
  try {
    await transitionResumableSessionToTerminal({
      id,
      ownerUserId,
      status: UPLOAD_SESSION_STATUS_FAILED,
    });
    await cleanupResumableSessionStaging({ id, tmpPath });
  } catch {
    // Keep the database reservation and owned path for worker recovery.
  }
};

const toStagingAllocationError = (error: unknown) => {
  const code = (error as NodeJS.ErrnoException).code ?? "";
  // The API answers a folder it may not write and a full disk by name.
  if (["EACCES", "EDQUOT", "ENOSPC"].includes(code)) return error;
  return new UploadAdmissionError("UPLOAD_STORAGE_CAPACITY_UNAVAILABLE");
};

/** A retried start: the session the first try made, which still holds its space. */
const replayResumableSession = async (
  earlier: {
    id: string;
    ownerUserId: string;
    status: string;
    expiresAt: Date;
    requestHash: string | null;
  },
  requestHash: string,
  now: Date,
) => {
  if (earlier.requestHash !== requestHash) {
    throw new StorageMutationConflictError("STORAGE_IDEMPOTENCY_KEY_REUSED");
  }
  // The first try is still creating its staging file.
  if (
    earlier.status === UPLOAD_SESSION_STATUS_ALLOCATING &&
    earlier.expiresAt > now
  ) {
    throw new UploadAdmissionError("UPLOAD_ADMISSION_BUSY");
  }
  const session = await findActiveResumableSession(
    earlier.id,
    earlier.ownerUserId,
    true,
    now,
  );
  // It is committing: its client already sent every byte, so this start is no
  // lost reply's retry.
  if (!session) {
    throw new StorageMutationConflictError("STORAGE_IDEMPOTENCY_KEY_REUSED");
  }
  return session;
};

export const createResumableSession = async (
  {
    ownerUserId,
    folderId,
    originalName,
    mimeType,
    totalSizeBytes,
    expectedChecksum,
    conflictStrategy,
    clientModifiedAt = null,
    protocolVersion = CURRENT_UPLOAD_PROTOCOL_VERSION,
    chunkSizeBytes = DEFAULT_RESUMABLE_CHUNK_SIZE,
    shareLinkId = null,
    idempotencyKey = null,
  }: {
    shareLinkId?: string | null;
    idempotencyKey?: string | null;
    ownerUserId: string;
    folderId: string | null;
    originalName: string;
    mimeType: string;
    totalSizeBytes: number;
    expectedChecksum: string | null;
    conflictStrategy: string;
    clientModifiedAt?: Date | null;
    protocolVersion?: number;
    chunkSizeBytes?: number | null;
  },
  now = new Date(),
  allocateStagingFile: (
    tmpPath: string,
  ) => Promise<void> = allocateEmptyStagingFile,
): Promise<ResumableSession> => {
  normalizeFileName(originalName);
  const id = randomUUID();
  const tmpPath = getTmpUploadPath(`rs-${id}`);
  const allocationExpiresAt = new Date(
    now.getTime() + UPLOAD_ALLOCATION_LEASE_MS,
  );
  const request = {
    folderId,
    originalName,
    mimeType: resolveUploadMimeType(mimeType, originalName),
    totalSizeBytes,
    expectedChecksum,
    protocolVersion,
    chunkSizeBytes,
    conflictStrategy,
    clientModifiedAt,
    shareLinkId,
  };
  const requestHash = hashStorageMutationRequest(request);

  const reserved = await reserveResumableSession({
    ...request,
    id,
    ownerUserId,
    tmpPath,
    expiresAt: allocationExpiresAt,
    idempotencyKey,
    requestHash,
  });
  if (reserved.id !== id) {
    return replayResumableSession(reserved, requestHash, now);
  }

  let allocatingFilesystem = true;
  try {
    await allocateStagingFile(tmpPath);
    allocatingFilesystem = false;
    return await activateResumableSession({ id, ownerUserId, now });
  } catch (error) {
    await recoverFailedResumableAllocation({ id, ownerUserId, tmpPath });
    if (allocatingFilesystem) throw toStagingAllocationError(error);
    throw error;
  }
};

export const findActiveResumableSession = async (
  id: string,
  ownerUserId: string,
  includeCompletedChunks = true,
  now = new Date(),
): Promise<ResumableSession | null> => {
  const row = await getDb()
    .selectFrom("UploadSession")
    .selectAll()
    .where("id", "=", id)
    .where("ownerUserId", "=", ownerUserId)
    .where("status", "in", [...RECEIVABLE_UPLOAD_SESSION_STATUSES])
    .where("expiresAt", ">", now)
    .executeTakeFirst();
  if (!row) return null;
  if (!includeCompletedChunks) return toSession(row);
  const chunks = await getDb()
    .selectFrom("UploadChunk")
    .selectAll()
    .where("sessionId", "=", id)
    .orderBy("chunkIndex")
    .execute();
  return toSession({ ...row, chunks });
};

/** A finished session, for a device that lost the reply and asks again. */
export const findCompletedResumableSession = async (
  id: string,
  ownerUserId: string,
): Promise<ResumableSession | null> => {
  const row = await getDb()
    .selectFrom("UploadSession")
    .selectAll()
    .where("id", "=", id)
    .where("ownerUserId", "=", ownerUserId)
    .where("status", "=", UPLOAD_SESSION_STATUS_COMPLETED)
    .where("committedFileId", "is not", null)
    .executeTakeFirst();
  return row ? toSession(row) : null;
};

export const findResumableSessionStatus = async (
  id: string,
  ownerUserId: string,
) =>
  (await getDb()
    .selectFrom("UploadSession")
    .select("status")
    .where("id", "=", id)
    .where("ownerUserId", "=", ownerUserId)
    .executeTakeFirst()) ?? null;

type WriteUploadChunkInput = CompletedUploadChunk & {
  sessionId: string;
  ownerUserId: string;
  writeBytes: (signal: AbortSignal) => Promise<number>;
};

const chunkRangeMatches = (
  existing: { startByte: string; endByte: string; sizeBytes: string },
  input: CompletedUploadChunk,
) =>
  BigInt(existing.startByte) === BigInt(input.startByte) &&
  BigInt(existing.endByte) === BigInt(input.endByte) &&
  BigInt(existing.sizeBytes) === BigInt(input.sizeBytes);

const findReceivableChunkSession = async (
  client: PostgresPoolClient,
  input: WriteUploadChunkInput,
  now: Date,
) => {
  const result = await client.query<{ receivedBytes: string }>(
    `SELECT "receivedBytes"
     FROM "UploadSession"
     WHERE "id" = $1
       AND "ownerUserId" = $2
       AND "status" = ANY($3::text[])
       AND "expiresAt" > $4`,
    [
      input.sessionId,
      input.ownerUserId,
      RECEIVABLE_UPLOAD_SESSION_STATUSES,
      now,
    ],
  );
  if (!result.rows[0]) throw new Error("UPLOAD_SESSION_NOT_RECEIVABLE");
  return result.rows[0];
};

const findRecordedUploadChunk = async (
  client: PostgresPoolClient,
  input: WriteUploadChunkInput,
) => {
  const result = await client.query<{
    startByte: string;
    endByte: string;
    sizeBytes: string;
  }>(
    `SELECT "startByte", "endByte", "sizeBytes"
     FROM "UploadChunk"
     WHERE "sessionId" = $1 AND "chunkIndex" = $2`,
    [input.sessionId, input.chunkIndex],
  );
  return result.rows[0] ?? null;
};

type UploadChunkConnectionState = {
  sessionLocked: boolean;
  chunkLocked: boolean;
  destroyClient: boolean;
};

const translateUploadChunkLockError = (error: unknown) =>
  error instanceof Error && "code" in error && error.code === "55P03"
    ? new Error("UPLOAD_CHUNK_LOCK_TIMEOUT", { cause: error })
    : error;

const acquireUploadChunkLocks = async (
  client: PostgresPoolClient,
  state: UploadChunkConnectionState,
  sessionLock: string,
  chunkLock: string,
) => {
  await client.query("SET lock_timeout = '15s'");
  await client.query(
    "SELECT pg_advisory_lock_shared(hashtextextended($1, 0))",
    [sessionLock],
  );
  state.sessionLocked = true;
  await client.query("SELECT pg_advisory_lock(hashtextextended($1, 0))", [
    chunkLock,
  ]);
  state.chunkLocked = true;
};

const releaseUploadChunkLocks = async (
  client: PostgresPoolClient,
  state: UploadChunkConnectionState,
  sessionLock: string,
  chunkLock: string,
) => {
  if (state.chunkLocked) {
    await client.query("SELECT pg_advisory_unlock(hashtextextended($1, 0))", [
      chunkLock,
    ]);
  }
  if (state.sessionLocked) {
    await client.query(
      "SELECT pg_advisory_unlock_shared(hashtextextended($1, 0))",
      [sessionLock],
    );
  }
  await client.query("RESET lock_timeout");
};

const recordWrittenUploadChunk = async (
  client: PostgresPoolClient,
  state: UploadChunkConnectionState,
  input: WriteUploadChunkInput,
  now: Date,
) => {
  await client.query("BEGIN");
  try {
    await findReceivableChunkSession(client, input, now);
    const completedAt = new Date();
    await client.query(
      `INSERT INTO "UploadChunk"
        ("id", "sessionId", "chunkIndex", "startByte", "endByte", "sizeBytes", "completedAt")
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [
        randomUUID(),
        input.sessionId,
        input.chunkIndex,
        input.startByte,
        input.endByte,
        input.sizeBytes,
        completedAt,
      ],
    );
    const updated = await client.query<{ receivedBytes: string }>(
      `UPDATE "UploadSession"
       SET "receivedBytes" = "receivedBytes" + $1,
           "status" = $2,
           "updatedAt" = $3
       WHERE "id" = $4
         AND "ownerUserId" = $5
         AND "status" = ANY($6::text[])
         AND "expiresAt" > $7
       RETURNING "receivedBytes"`,
      [
        input.sizeBytes,
        UPLOAD_SESSION_STATUS_RECEIVING,
        completedAt,
        input.sessionId,
        input.ownerUserId,
        RECEIVABLE_UPLOAD_SESSION_STATUSES,
        now,
      ],
    );
    if (!updated.rows[0]) throw new Error("UPLOAD_SESSION_NOT_RECEIVABLE");
    await client.query("COMMIT");
    return Number(updated.rows[0].receivedBytes);
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {
      state.destroyClient = true;
    });
    throw error;
  }
};

export const writeAndRecordUploadChunk = async (
  input: WriteUploadChunkInput,
) => {
  const now = new Date();
  const sessionLock = `upload-session:${input.sessionId}`;
  const chunkLock = `upload-chunk:${input.sessionId}:${input.chunkIndex}`;
  const client = await getUploadPostgresPool().connect();
  const lockAbort = new AbortController();
  const state: UploadChunkConnectionState = {
    sessionLocked: false,
    chunkLocked: false,
    destroyClient: false,
  };
  const abortOnClientError = (error: Error) => {
    state.destroyClient = true;
    lockAbort.abort(error);
  };
  client.on("error", abortOnClientError);

  try {
    await acquireUploadChunkLocks(client, state, sessionLock, chunkLock);

    const session = await findReceivableChunkSession(client, input, now);
    const existing = await findRecordedUploadChunk(client, input);
    if (existing) {
      if (!chunkRangeMatches(existing, input)) {
        throw new Error("CHUNK_RANGE_CONFLICT");
      }
      return Number(session.receivedBytes);
    }

    const writtenLength = await input.writeBytes(lockAbort.signal);
    if (writtenLength !== input.sizeBytes) {
      throw new Error("CHUNK_LENGTH_MISMATCH");
    }
    lockAbort.signal.throwIfAborted();
    return await recordWrittenUploadChunk(client, state, input, now);
  } catch (error) {
    throw translateUploadChunkLockError(error);
  } finally {
    if (!state.destroyClient) {
      try {
        await releaseUploadChunkLocks(client, state, sessionLock, chunkLock);
      } catch {
        state.destroyClient = true;
      }
    }
    client.off("error", abortOnClientError);
    client.release(state.destroyClient);
  }
};

export const updateSessionProgress = async (
  id: string,
  receivedBytes: number,
): Promise<void> => {
  const updated = await getDb()
    .updateTable("UploadSession")
    .set({
      receivedBytes: BigInt(receivedBytes),
      status: UPLOAD_SESSION_STATUS_RECEIVING,
    })
    .where("id", "=", id)
    .where("status", "in", [...RECEIVABLE_UPLOAD_SESSION_STATUSES])
    .where("expiresAt", ">", new Date())
    .executeTakeFirst();
  if (updated.numUpdatedRows !== 1n)
    throw new Error("UPLOAD_SESSION_NOT_RECEIVABLE");
};

// Only reserving a session takes the shared capacity rows. The steps after it
// keep or free the space a session holds, so they lock just that session.
export const beginSessionCommit = async ({
  id,
  ownerUserId,
  expectedChecksum,
  now = new Date(),
}: {
  id: string;
  ownerUserId: string;
  expectedChecksum: string | null;
  now?: Date;
}) =>
  runUploadTransaction(async (tx) => {
    await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`upload-session:${id}`}, 0))`.execute(
      tx,
    );
    const rows = (
      await sql<{ id: string }>`
      SELECT "id"
      FROM "UploadSession"
      WHERE "id" = ${id}
        AND "ownerUserId" = ${ownerUserId}
        AND "status" IN ('created', 'receiving')
        AND "expiresAt" > ${now}
      FOR UPDATE NOWAIT
    `.execute(tx)
    ).rows;
    if (!rows[0]) throw new Error("UPLOAD_SESSION_NOT_RECEIVABLE");
    // Each attempt sets its own expiry, so it also names the attempt.
    const attempt = new Date(now.getTime() + UPLOAD_SESSION_TTL_MS);
    await tx
      .updateTable("UploadSession")
      .set({ status: "committing", expectedChecksum, expiresAt: attempt })
      .where("id", "=", id)
      .returning("id")
      .executeTakeFirstOrThrow();
    return attempt;
  });

/**
 * Keeps a committing session marked alive until the returned stop runs, so
 * cleanup can tell this request from one that died mid-commit.
 */
export const keepSessionCommitAlive = (id: string, ownerUserId: string) => {
  const timer = setInterval(() => {
    void getDb()
      .updateTable("UploadSession")
      .set({ updatedAt: new Date() })
      .where("id", "=", id)
      .where("ownerUserId", "=", ownerUserId)
      .where("status", "=", UPLOAD_SESSION_STATUS_COMMITTING)
      .execute()
      .catch(() => undefined);
  }, UPLOAD_COMMIT_HEARTBEAT_MS);
  timer.unref();
  return () => clearInterval(timer);
};

const lockCommittingSession = async ({
  tx,
  id,
  ownerUserId,
  requireUnreleasedReservation = false,
  attempt,
}: {
  tx: Db;
  id: string;
  ownerUserId: string;
  requireUnreleasedReservation?: boolean;
  /** Only this commit attempt, from `beginSessionCommit`. */
  attempt?: Date;
}) => {
  const unreleasedConditions = requireUnreleasedReservation
    ? sql`AND "stagingReleasedAt" IS NULL AND "committedFileId" IS NULL`
    : sql``;
  const attemptCondition = attempt ? sql`AND "expiresAt" = ${attempt}` : sql``;
  const { rows } = await sql<{ id: string }>`
    SELECT "id"
    FROM "UploadSession"
    WHERE "id" = ${id}
      AND "ownerUserId" = ${ownerUserId}
      AND "status" = 'committing'
      ${unreleasedConditions}
      ${attemptCondition}
    FOR UPDATE NOWAIT
  `.execute(tx);
  if (!rows[0]) throw new Error("UPLOAD_SESSION_NOT_COMMITTING");
};

export const completeResumableSessionWithFile = async <T>({
  id,
  ownerUserId,
  committedFileId,
  callback,
  now = new Date(),
}: {
  id: string;
  ownerUserId: string;
  committedFileId: string;
  callback: (tx: Db) => Promise<T>;
  now?: Date;
}) =>
  runUploadTransaction(
    async (tx) => {
      await lockCommittingSession({ tx, id, ownerUserId });

      const result = await callback(tx);
      await tx.deleteFrom("UploadChunk").where("sessionId", "=", id).execute();
      await tx
        .updateTable("UploadSession")
        .set({
          status: UPLOAD_SESSION_STATUS_COMPLETED,
          terminalAt: now,
          stagingReleasedAt: now,
          committedFileId,
          cleanupLastError: null,
        })
        .where("id", "=", id)
        .returning("id")
        .executeTakeFirstOrThrow();
      return result;
    },
    { admitted: true },
  );

const resumableRecoveryErrorMessage = (error: unknown) =>
  (error instanceof Error ? error.message : "Unknown commit recovery error.")
    .slice(0, 2_000)
    .trim();

export const recordResumableCommitRecoveryError = async ({
  id,
  ownerUserId,
  error,
  now = new Date(),
}: {
  id: string;
  ownerUserId: string;
  error: unknown;
  now?: Date;
}) =>
  getDb()
    .updateTable("UploadSession")
    .set((eb) => ({
      cleanupAttemptCount: eb("cleanupAttemptCount", "+", 1),
      cleanupLastAttemptAt: now,
      cleanupLastError: resumableRecoveryErrorMessage(error),
    }))
    .where("id", "=", id)
    .where("ownerUserId", "=", ownerUserId)
    .where("status", "=", UPLOAD_SESSION_STATUS_COMMITTING)
    .where("stagingReleasedAt", "is", null)
    .execute();

/**
 * Puts this commit attempt's session back to receiving. A newer attempt's
 * commit is left alone: back in receiving, a cancel could delete the staging
 * file its journal entry still needs.
 */
export const restoreResumableSessionAfterCommitRollback = async ({
  id,
  ownerUserId,
  error,
  attempt,
  now = new Date(),
}: {
  id: string;
  ownerUserId: string;
  error: unknown;
  attempt: Date | null;
  now?: Date;
}) =>
  runUploadTransaction(
    async (tx) => {
      await lockCommittingSession({
        tx,
        id,
        ownerUserId,
        requireUnreleasedReservation: true,
        attempt: attempt ?? undefined,
      });

      await tx
        .updateTable("UploadSession")
        .set((eb) => ({
          status: UPLOAD_SESSION_STATUS_RECEIVING,
          expiresAt: new Date(now.getTime() + UPLOAD_SESSION_TTL_MS),
          cleanupAttemptCount: eb("cleanupAttemptCount", "+", 1),
          cleanupLastAttemptAt: now,
          cleanupLastError: resumableRecoveryErrorMessage(error),
        }))
        .where("id", "=", id)
        .returning("id")
        .executeTakeFirstOrThrow();
    },
    { admitted: true },
  );

const transitionResumableSessionToTerminal = async ({
  id,
  ownerUserId,
  status,
  committedFileId,
  stagingReleasedAt,
  attempt,
  now = new Date(),
}: {
  id: string;
  ownerUserId: string;
  status:
    | typeof UPLOAD_SESSION_STATUS_COMPLETED
    | typeof UPLOAD_SESSION_STATUS_FAILED
    | typeof UPLOAD_SESSION_STATUS_CANCELLED;
  committedFileId?: string | null;
  stagingReleasedAt?: Date | null;
  /** The commit attempt that ends the session, from `beginSessionCommit`. */
  attempt?: Date;
  now?: Date;
}) =>
  runUploadTransaction(
    async (tx) => {
      await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`upload-session:${id}`}, 0))`.execute(
        tx,
      );
      const rows = (
        await sql<{ id: string; status: string; expiresAt: Date }>`
      SELECT "id", "status", "expiresAt"
      FROM "UploadSession"
      WHERE "id" = ${id} AND "ownerUserId" = ${ownerUserId}
      FOR UPDATE NOWAIT
    `.execute(tx)
      ).rows;
      const session = rows[0];
      if (!session) return false;
      if (
        ["completed", "failed", "cancelled", "expired"].includes(session.status)
      ) {
        return true;
      }
      // A cancel that lost the race to the commit must leave the staged bytes
      // to the journal; only the commit's own path may end that session.
      if (
        status === UPLOAD_SESSION_STATUS_CANCELLED &&
        session.status === UPLOAD_SESSION_STATUS_COMMITTING
      ) {
        return false;
      }
      // Cleanup may have handed a quiet commit to a newer attempt; an older
      // one must not end it.
      if (
        attempt &&
        (session.status !== UPLOAD_SESSION_STATUS_COMMITTING ||
          session.expiresAt.getTime() !== attempt.getTime())
      ) {
        return false;
      }
      await tx.deleteFrom("UploadChunk").where("sessionId", "=", id).execute();
      await tx
        .updateTable("UploadSession")
        .set({
          status,
          terminalAt: now,
          committedFileId,
          ...(stagingReleasedAt === undefined ? {} : { stagingReleasedAt }),
        })
        .where("id", "=", id)
        .returning("id")
        .executeTakeFirstOrThrow();
      return true;
    },
    { admitted: true },
  );

/** Fails this commit attempt and removes its staging, unless the session moved on. */
export const failAndCleanupResumableSession = async ({
  id,
  ownerUserId,
  tmpPath,
  attempt,
}: {
  id: string;
  ownerUserId: string;
  tmpPath: string;
  attempt: Date;
}) => {
  const ended = await transitionResumableSessionToTerminal({
    id,
    ownerUserId,
    status: UPLOAD_SESSION_STATUS_FAILED,
    attempt,
  });
  return ended && cleanupResumableSessionStaging({ id, tmpPath });
};

export const cancelAndCleanupResumableSession = async ({
  id,
  ownerUserId,
  tmpPath,
}: {
  id: string;
  ownerUserId: string;
  tmpPath: string;
}) => {
  const ended = await transitionResumableSessionToTerminal({
    id,
    ownerUserId,
    status: UPLOAD_SESSION_STATUS_CANCELLED,
  });
  if (ended) forgetRollingChecksum(id);
  return ended && cleanupResumableSessionStaging({ id, tmpPath });
};
