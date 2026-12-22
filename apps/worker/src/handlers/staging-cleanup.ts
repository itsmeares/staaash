import path from "node:path";
import { access, lstat, opendir, rm } from "node:fs/promises";

import { pruneFinishedJobs, type BackgroundJobRecord } from "@staaash/db/jobs";
import { resolveUploadStagingRetentionHours } from "@staaash/config";
import {
  type Database,
  type Db,
  type ExpressionBuilder,
  getDb,
  sql,
} from "@staaash/db/client";
import { pruneStorageChanges } from "@staaash/db/storage-changes";
import { pruneFinishedStorageMutations } from "@staaash/db/storage-mutations";
import {
  ACTIVE_UPLOAD_SESSION_STATUSES,
  TERMINAL_UPLOAD_SESSION_STATUSES,
  UPLOAD_COMMIT_STALE_MS,
  UPLOAD_SESSION_STATUS_COMMITTING,
  UPLOAD_SESSION_STATUS_EXPIRED,
  UPLOAD_SESSION_STATUS_RECEIVING,
  UPLOAD_SESSION_TTL_MS,
  UPLOAD_TERMINAL_RETENTION_MS,
} from "@staaash/db/upload-sessions";

import { cleanupExpiredStagingFiles } from "../storage-maintenance.js";
import type { WorkerStoragePaths } from "../storage-maintenance.js";
import type { JobContext } from "../job-context.js";

const MAX_ERROR_LENGTH = 2_000;
const CLEANUP_BATCH_SIZE = 500;

/** Limits session cleanup to one person's uploads; empty means everyone's. */
type SessionScope = { ownerUserId?: string };

const inScope =
  ({ ownerUserId }: SessionScope) =>
  (eb: ExpressionBuilder<Database, "UploadSession">) =>
    ownerUserId === undefined
      ? eb.lit(true)
      : eb("UploadSession.ownerUserId", "=", ownerUserId);

const errorMessage = (error: unknown) =>
  (error instanceof Error ? error.message : "Unknown error.").slice(
    0,
    MAX_ERROR_LENGTH,
  );

const resolveStagingCleanupTtlMs = async ({
  client,
  storagePaths,
}: {
  client: Db;
  storagePaths: WorkerStoragePaths;
}): Promise<{ ttlMs: number | null; warning?: string }> => {
  if (storagePaths.uploadStagingRetentionHoursOverride !== undefined) {
    return { ttlMs: storagePaths.uploadStagingTtlMs };
  }

  try {
    const settings = await client
      .selectFrom("SystemSettings")
      .select("uploadStagingRetentionHours")
      .where("id", "=", "singleton")
      .executeTakeFirst();
    const retentionHours = resolveUploadStagingRetentionHours({
      databaseHours: settings?.uploadStagingRetentionHours,
    });
    return { ttlMs: retentionHours * 60 * 60 * 1000 };
  } catch (error) {
    return {
      ttlMs: null,
      warning: `staging settings: ${errorMessage(error)}`,
    };
  }
};

const pathIsInside = (root: string, candidate: string) => {
  const relative = path.relative(path.resolve(root), path.resolve(candidate));
  return (
    relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative)
  );
};

const pathIsAbsent = async (targetPath: string) => {
  try {
    await access(targetPath);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT";
  }
};

const getPathPresence = async (targetPath: string) => {
  try {
    await access(targetPath);
    return "present" as const;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return "absent" as const;
    }
    throw error;
  }
};

const GENERATED_TEMP_NAMESPACES = ["derivatives", "archives"] as const;
type GeneratedTempNamespace = (typeof GENERATED_TEMP_NAMESPACES)[number];

const generatedEntityId = (namespace: GeneratedTempNamespace, name: string) =>
  namespace === "derivatives"
    ? name.match(/^(.+)\.(?:jpg|mp4)\.tmp$/)?.[1]
    : name.match(/^(.+)\.zip\.tmp$/)?.[1];

const listGeneratedTemps = async (storagePaths: WorkerStoragePaths) => {
  const temps: Array<{
    namespace: GeneratedTempNamespace;
    entityId: string;
    absolutePath: string;
  }> = [];
  for (const namespace of GENERATED_TEMP_NAMESPACES) {
    const root = path.resolve(storagePaths.tmpRoot, namespace);
    let directory;
    try {
      directory = await opendir(root);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    for await (const entry of directory) {
      const entityId = generatedEntityId(namespace, entry.name);
      if (!entry.isFile() || !entityId) continue;
      temps.push({
        namespace,
        entityId,
        absolutePath: path.resolve(root, entry.name),
      });
    }
  }
  return temps;
};

const listActiveGeneratedPaths = async ({
  client,
  storagePaths,
  derivativeIds,
}: {
  client: Db;
  storagePaths: WorkerStoragePaths;
  derivativeIds: string[];
}) => {
  const [activeJobs, derivatives] = await Promise.all([
    client
      .selectFrom("BackgroundJob")
      .select(["kind", "dedupeKey"])
      .where("kind", "in", [
        "media.derivative.generate",
        "zip.archive.generate",
      ])
      .where("status", "in", ["queued", "running"])
      .execute(),
    client
      .selectFrom("MediaDerivative")
      .select(["id", "fileId", "kind", "profile"])
      .where("id", "in", derivativeIds)
      .execute(),
  ]);
  const activeKeys = new Set(activeJobs.flatMap((job) => job.dedupeKey ?? []));
  const activeGeneratedPaths = new Set(
    derivatives
      .filter((item) =>
        activeKeys.has(
          `media.derivative.generate:${item.fileId}:${item.kind}:${item.profile}`,
        ),
      )
      .flatMap((item) => [
        path.resolve(storagePaths.tmpRoot, "derivatives", `${item.id}.jpg.tmp`),
        path.resolve(storagePaths.tmpRoot, "derivatives", `${item.id}.mp4.tmp`),
      ]),
  );
  for (const key of activeKeys) {
    if (!key.startsWith("zip.archive.generate:")) continue;
    activeGeneratedPaths.add(
      path.resolve(
        storagePaths.tmpRoot,
        "archives",
        `${key.slice("zip.archive.generate:".length)}.zip.tmp`,
      ),
    );
  }
  return activeGeneratedPaths;
};

/**
 * A generated temp is job output that no journal owns yet. A publish journal
 * owns its temp from the moment it is prepared, and every path an unfinished
 * mutation names is in `protectedPaths`; a queued or running job still owns
 * its own temp. Anything
 * else past retention was left by a job that died before handing it over, and
 * is a rebuildable derivative or archive, so it is removed like upload staging.
 */
const removeAbandonedGeneratedTemps = async ({
  client,
  storagePaths,
  protectedPaths,
  now,
  removeStagingPath,
}: {
  client: Db;
  storagePaths: WorkerStoragePaths;
  protectedPaths: Set<string>;
  now: Date;
  removeStagingPath: (targetPath: string) => Promise<void>;
}) => {
  const temps = await listGeneratedTemps(storagePaths);
  if (temps.length === 0) return [];
  const activeGeneratedPaths = await listActiveGeneratedPaths({
    client,
    storagePaths,
    derivativeIds: temps
      .filter((temp) => temp.namespace === "derivatives")
      .map((temp) => temp.entityId),
  });
  const warnings: string[] = [];
  for (const { absolutePath } of temps) {
    if (
      protectedPaths.has(absolutePath) ||
      activeGeneratedPaths.has(absolutePath)
    ) {
      continue;
    }
    try {
      const info = await lstat(absolutePath);
      if (
        !info.isFile() ||
        now.getTime() - info.mtime.getTime() < storagePaths.uploadStagingTtlMs
      ) {
        continue;
      }
      await removeStagingPath(absolutePath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      const key = path.relative(storagePaths.tmpRoot, absolutePath);
      warnings.push(`generated temp ${key}: ${errorMessage(error)}`);
    }
  }
  return warnings;
};

const recordSessionCleanupFailure = async ({
  client,
  sessionId,
  error,
  now,
}: {
  client: Db;
  sessionId: string;
  error: unknown;
  now: Date;
}) => {
  await client
    .updateTable("UploadSession")
    .set((eb) => ({
      cleanupAttemptCount: eb("cleanupAttemptCount", "+", 1),
      cleanupLastAttemptAt: now,
      cleanupLastError: errorMessage(error),
    }))
    .where("id", "=", sessionId)
    .execute();
};

const expireStaleSessions = async ({
  client,
  scope,
  now,
}: {
  client: Db;
  scope: SessionScope;
  now: Date;
}) => {
  const expirableStatuses = [...ACTIVE_UPLOAD_SESSION_STATUSES];
  const sessions = await client
    .selectFrom("UploadSession")
    .select("id")
    .where(inScope(scope))
    .where("status", "in", expirableStatuses)
    .where("expiresAt", "<=", now)
    .limit(CLEANUP_BATCH_SIZE)
    .execute();

  for (const session of sessions) {
    await client.transaction().execute(async (tx) => {
      await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`upload-session:${session.id}`}, 0))`.execute(
        tx,
      );
      const result = await tx
        .updateTable("UploadSession")
        .set({ status: UPLOAD_SESSION_STATUS_EXPIRED, terminalAt: now })
        .where("id", "=", session.id)
        .where("status", "in", expirableStatuses)
        .where("expiresAt", "<=", now)
        .executeTakeFirst();
      if (result.numUpdatedRows > 0n) {
        await tx
          .deleteFrom("UploadChunk")
          .where("sessionId", "=", session.id)
          .execute();
      }
    });
  }
};

const recoverStaleCommittingSessions = async ({
  client,
  scope,
  tmpRoot,
  now,
}: {
  client: Db;
  scope: SessionScope;
  tmpRoot: string;
  now: Date;
}) => {
  // The completing request stops touching the session when it dies.
  const quietSince = new Date(now.getTime() - UPLOAD_COMMIT_STALE_MS);
  const stale = (eb: ExpressionBuilder<Database, "UploadSession">) =>
    eb.and([
      eb("status", "=", UPLOAD_SESSION_STATUS_COMMITTING),
      eb("updatedAt", "<=", quietSince),
      eb("stagingReleasedAt", "is", null),
      eb("committedFileId", "is", null),
      eb("storageMutationId", "is", null),
    ]);
  const sessions = await client
    .selectFrom("UploadSession")
    .select(["id", "tmpPath", "conflictStrategy"])
    .where(inScope(scope))
    .where(stale)
    .limit(CLEANUP_BATCH_SIZE)
    .execute();
  const warnings: string[] = [];

  for (const session of sessions) {
    let message: string;
    try {
      if (session.conflictStrategy === "replace") {
        throw new Error(
          "Commit outcome ambiguous: replacement storage state requires reconciliation.",
        );
      }
      if (!pathIsInside(tmpRoot, session.tmpPath)) {
        throw new Error("Session staging path is outside the temporary root.");
      }
      const presence = await getPathPresence(session.tmpPath);
      if (presence === "absent") {
        throw new Error(
          "Commit outcome ambiguous: original staging path is missing.",
        );
      }

      message =
        "Recovered stale committing session: original staging file is present.";
      const result = await client
        .updateTable("UploadSession")
        .set((eb) => ({
          status: UPLOAD_SESSION_STATUS_RECEIVING,
          expiresAt: new Date(now.getTime() + UPLOAD_SESSION_TTL_MS),
          cleanupAttemptCount: eb("cleanupAttemptCount", "+", 1),
          cleanupLastAttemptAt: now,
          cleanupLastError: message,
        }))
        .where("id", "=", session.id)
        .where(stale)
        .executeTakeFirst();
      if (result.numUpdatedRows > 0n)
        warnings.push(`${session.id}: ${message}`);
    } catch (error) {
      message = errorMessage(error);
      warnings.push(`${session.id}: ${message}`);
      await recordSessionCleanupFailure({
        client,
        sessionId: session.id,
        error,
        now,
      }).catch(() => undefined);
    }
  }

  return warnings;
};

const deleteTerminalChunks = async (client: Db, scope: SessionScope) => {
  await client
    .deleteFrom("UploadChunk")
    .where("sessionId", "in", (eb) =>
      eb
        .selectFrom("UploadSession")
        .select("id")
        .where(inScope(scope))
        .where("status", "in", [...TERMINAL_UPLOAD_SESSION_STATUSES]),
    )
    .execute();
};

const releaseTerminalStaging = async ({
  client,
  scope,
  tmpRoot,
  now,
  removeStagingPath,
}: {
  client: Db;
  scope: SessionScope;
  tmpRoot: string;
  now: Date;
  removeStagingPath: (targetPath: string) => Promise<void>;
}) => {
  const warnings: string[] = [];
  const sessions = await client
    .selectFrom("UploadSession")
    .select(["id", "tmpPath"])
    .where(inScope(scope))
    .where("status", "in", [...TERMINAL_UPLOAD_SESSION_STATUSES])
    .where("stagingReleasedAt", "is", null)
    .orderBy("cleanupLastAttemptAt")
    .orderBy("terminalAt")
    .limit(CLEANUP_BATCH_SIZE)
    .execute();

  for (const session of sessions) {
    try {
      if (!pathIsInside(tmpRoot, session.tmpPath)) {
        throw new Error("Session staging path is outside the temporary root.");
      }
      await removeStagingPath(session.tmpPath);
      if (!(await pathIsAbsent(session.tmpPath))) {
        throw new Error("Staging path still exists after deletion.");
      }
      await client
        .updateTable("UploadSession")
        .set((eb) => ({
          stagingReleasedAt: now,
          cleanupAttemptCount: eb("cleanupAttemptCount", "+", 1),
          cleanupLastAttemptAt: now,
          cleanupLastError: null,
        }))
        .where("id", "=", session.id)
        .where("stagingReleasedAt", "is", null)
        .execute();
    } catch (error) {
      warnings.push(`${session.id}: ${errorMessage(error)}`);
      await recordSessionCleanupFailure({
        client,
        sessionId: session.id,
        error,
        now,
      }).catch(() => undefined);
    }
  }
  return warnings;
};

const deleteRetainedTerminalSessions = async ({
  client,
  scope,
  now,
  deleteTerminalRows,
}: {
  client: Db;
  scope: SessionScope;
  now: Date;
  deleteTerminalRows: (sessionIds: string[]) => Promise<unknown>;
}) => {
  const cutoff = new Date(now.getTime() - UPLOAD_TERMINAL_RETENTION_MS);
  const sessions = await client
    .selectFrom("UploadSession")
    .select("id")
    .where(inScope(scope))
    .where("status", "in", [...TERMINAL_UPLOAD_SESSION_STATUSES])
    .where("stagingReleasedAt", "is not", null)
    .where("terminalAt", "<=", cutoff)
    .orderBy("terminalAt")
    .limit(CLEANUP_BATCH_SIZE)
    .execute();
  if (sessions.length === 0) return [];
  const sessionIds = sessions.map((session) => session.id);

  try {
    await deleteTerminalRows(sessionIds);
    return [];
  } catch (error) {
    const message = errorMessage(error);
    await client
      .updateTable("UploadSession")
      .set((eb) => ({
        cleanupAttemptCount: eb("cleanupAttemptCount", "+", 1),
        cleanupLastAttemptAt: now,
        cleanupLastError: message,
      }))
      .where("id", "in", sessionIds)
      .execute()
      .catch(() => undefined);
    return [`terminal rows: ${message}`];
  }
};

const RESTORE_RUNS_KEPT = 20;
const WORKER_ROWS_KEPT_DAYS = 30;

/**
 * Records that only describe the past. The sync change log keeps 90 days,
 * finished storage changes 30;
 * sign-in codes, invite links and sign-ins go once they no longer work.
 */
// fallow-ignore-next-line unused-export
export const pruneOldRecords = async (now = new Date()) => {
  const db = getDb();
  await pruneStorageChanges(db, now);
  await db.deleteFrom("DeviceAuthCode").where("expiresAt", "<", now).execute();
  await pruneFinishedJobs(db, now);
  await pruneFinishedStorageMutations(db, now);
  // A device's app window has its own session; deleting the device would end it.
  await db
    .deleteFrom("Session as session")
    .where((eb) =>
      eb.or([eb("revokedAt", "is not", null), eb("expiresAt", "<", now)]),
    )
    .where((eb) =>
      eb.not(
        eb.exists(
          eb
            .selectFrom("Session as web")
            .select("web.id")
            .whereRef("web.deviceSessionId", "=", "session.id")
            .where("web.revokedAt", "is", null)
            .where("web.expiresAt", ">", now),
        ),
      ),
    )
    .execute();
  // The admin page lists at most this many restore checks.
  const oldestShown = await db
    .selectFrom("RestoreReconciliationRun")
    .select("createdAt")
    .orderBy("createdAt", "desc")
    .orderBy("id", "desc")
    .offset(RESTORE_RUNS_KEPT - 1)
    .limit(1)
    .executeTakeFirst();
  if (oldestShown) {
    await db
      .deleteFrom("RestoreReconciliationRun")
      .where("createdAt", "<", oldestShown.createdAt)
      .where("status", "in", ["succeeded", "failed"])
      .execute();
  }
  await db
    .deleteFrom("WorkerInstance")
    .where(
      "lastHeartbeatAt",
      "<",
      new Date(now.getTime() - WORKER_ROWS_KEPT_DAYS * 86_400_000),
    )
    .execute();
};

export const cleanupUploadSessionLifecycle = async ({
  client = getDb(),
  scope = {},
  storagePaths,
  stagingTtlMs,
  now = new Date(),
  removeStagingPath = (targetPath) => rm(targetPath, { force: true }),
  deleteTerminalRows = (sessionIds) =>
    client.deleteFrom("UploadSession").where("id", "in", sessionIds).execute(),
}: {
  client?: Db;
  scope?: SessionScope;
  storagePaths: WorkerStoragePaths;
  stagingTtlMs?: number | null;
  now?: Date;
  removeStagingPath?: (targetPath: string) => Promise<void>;
  deleteTerminalRows?: (sessionIds: string[]) => Promise<unknown>;
}) => {
  const warnings: string[] = [];
  warnings.push(
    ...(await recoverStaleCommittingSessions({
      client,
      scope,
      tmpRoot: storagePaths.tmpRoot,
      now,
    })),
  );
  await expireStaleSessions({ client, scope, now });

  try {
    await deleteTerminalChunks(client, scope);
  } catch (error) {
    warnings.push(`terminal chunks: ${errorMessage(error)}`);
  }

  warnings.push(
    ...(await releaseTerminalStaging({
      client,
      scope,
      tmpRoot: storagePaths.tmpRoot,
      now,
      removeStagingPath,
    })),
  );
  warnings.push(
    ...(await deleteRetainedTerminalSessions({
      client,
      scope,
      now,
      deleteTerminalRows,
    })),
  );

  const protectedSessions = await client
    .selectFrom("UploadSession")
    .select(["id", "tmpPath"])
    .where("stagingReleasedAt", "is", null)
    .execute();
  // Unfinished mutations keep every path they name, including recovery
  // records that list leftovers as delete targets for an operator.
  const protectedMutationPaths = await client
    .selectFrom("StorageMutationStep")
    .innerJoin(
      "StorageMutation",
      "StorageMutation.id",
      "StorageMutationStep.mutationId",
    )
    .select(["sourceKey", "targetKey"])
    .where("StorageMutation.status", "in", [
      "preparing",
      "prepared",
      "running",
      "retrying",
      "metadata_committed",
      "finalizing",
      "recovery_required",
    ])
    .execute();
  const protectedPaths = new Set([
    ...protectedSessions.map((session) => path.resolve(session.tmpPath)),
    ...protectedMutationPaths.flatMap((step) =>
      [step.sourceKey, step.targetKey].flatMap((key) =>
        key ? [path.resolve(storagePaths.filesRoot, key)] : [],
      ),
    ),
  ]);
  const effectiveStagingTtlMs =
    stagingTtlMs === undefined ? storagePaths.uploadStagingTtlMs : stagingTtlMs;
  if (effectiveStagingTtlMs !== null) {
    const effectiveStoragePaths = {
      ...storagePaths,
      uploadStagingTtlMs: effectiveStagingTtlMs,
    };
    try {
      warnings.push(
        ...(await removeAbandonedGeneratedTemps({
          client,
          storagePaths: effectiveStoragePaths,
          protectedPaths,
          now,
          removeStagingPath,
        })),
      );
    } catch (error) {
      warnings.push(`generated temp: ${errorMessage(error)}`);
    }
    try {
      await cleanupExpiredStagingFiles({
        tmpRoot: storagePaths.tmpRoot,
        ttlMs: effectiveStagingTtlMs,
        protectedPaths: [...protectedPaths],
        now,
      });
    } catch (error) {
      warnings.push(`orphan staging: ${errorMessage(error)}`);
    }
  }

  return warnings;
};

export const handleStagingCleanup = async (
  job: BackgroundJobRecord,
  storagePaths: WorkerStoragePaths,
  context?: JobContext,
): Promise<void> => {
  const client = getDb();
  const stagingSettings = await resolveStagingCleanupTtlMs({
    client,
    storagePaths,
  });
  const warnings = await cleanupUploadSessionLifecycle({
    client,
    storagePaths,
    stagingTtlMs: stagingSettings.ttlMs,
  });
  if (stagingSettings.warning) warnings.unshift(stagingSettings.warning);
  try {
    await pruneOldRecords();
  } catch (error) {
    warnings.push(`old records: ${errorMessage(error)}`);
  }
  if (warnings.length > 0) {
    await context?.emitEvent(
      "cleanup_warning",
      "Staging cleanup completed with retryable failures.",
      {
        failureCount: warnings.length,
        failures: warnings.slice(0, 20),
      },
    );
    await context?.updateProgress({
      cleanupFailureCount: warnings.length,
      cleanupFailures: warnings.slice(0, 20),
    });
    console.warn(
      "[worker] Staging cleanup completed with retryable failures.",
      {
        jobId: job.id,
        failureCount: warnings.length,
        failures: warnings.slice(0, 20),
      },
    );
  }
};
