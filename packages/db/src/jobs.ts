import { setTimeout as delay } from "node:timers/promises";
import type { ExpressionBuilder, Selectable, Updateable } from "kysely";

import { type Db, getDb, sql, toJson } from "./client";
import type { DB, JobStatus } from "./generated/database";
import { storageSqlState } from "./storage-transactions";

export const STAGING_CLEANUP_JOB_KIND = "staging.cleanup";
export const TRASH_RETENTION_JOB_KIND = "trash.retention";
export const UPDATE_CHECK_JOB_KIND = "update.check";
export const RESTORE_RECONCILE_JOB_KIND = "restore.reconcile";
export const MEDIA_DERIVATIVE_GENERATE_JOB_KIND = "media.derivative.generate";
export const MEDIA_DERIVATIVE_CLEANUP_JOB_KIND = "media.derivative.cleanup";
export const ZIP_ARCHIVE_GENERATE_JOB_KIND = "zip.archive.generate" as const;
export const ZIP_ARCHIVE_CLEANUP_JOB_KIND = "zip.archive.cleanup" as const;
export const FILE_TEXT_READ_JOB_KIND = "file.text.read" as const;
export const FILE_VERSION_RETENTION_JOB_KIND = "file.version.retention";
export const ACCOUNT_DELETE_JOB_KIND = "account.delete" as const;
export const BACKUP_RUN_JOB_KIND = "backup.run" as const;
export const BACKUP_CHECK_JOB_KIND = "backup.check" as const;

export const DEFAULT_BACKGROUND_JOB_QUEUE = "default";
const SMALL_ARCHIVE_PRIORITY = 1;
export type BackgroundJobLane =
  | "general"
  | "small-archive"
  | "small-media"
  | "text"
  | "backup";
export const STAGING_CLEANUP_SCHEDULE_WINDOW_MS = 15 * 60 * 1000;
export const BACKGROUND_JOB_LEASE_MS = 60_000;
export const BACKGROUND_JOB_RETRY_DELAY_MS = 30_000;
export const BACKGROUND_JOB_RETRY_DELAY_MAX_MS = 15 * 60 * 1000;
export const BACKGROUND_JOB_STATE_CHANGED_CHANNEL = "staaash_job_state_changed";

export type SupportedBackgroundJobKind =
  | typeof STAGING_CLEANUP_JOB_KIND
  | typeof TRASH_RETENTION_JOB_KIND
  | typeof UPDATE_CHECK_JOB_KIND
  | typeof RESTORE_RECONCILE_JOB_KIND
  | typeof MEDIA_DERIVATIVE_GENERATE_JOB_KIND
  | typeof MEDIA_DERIVATIVE_CLEANUP_JOB_KIND
  | typeof ZIP_ARCHIVE_GENERATE_JOB_KIND
  | typeof ZIP_ARCHIVE_CLEANUP_JOB_KIND
  | typeof FILE_TEXT_READ_JOB_KIND
  | typeof FILE_VERSION_RETENTION_JOB_KIND
  | typeof ACCOUNT_DELETE_JOB_KIND
  | typeof BACKUP_RUN_JOB_KIND
  | typeof BACKUP_CHECK_JOB_KIND;

export const ALL_SUPPORTED_JOB_KINDS: SupportedBackgroundJobKind[] = [
  STAGING_CLEANUP_JOB_KIND,
  TRASH_RETENTION_JOB_KIND,
  UPDATE_CHECK_JOB_KIND,
  RESTORE_RECONCILE_JOB_KIND,
  MEDIA_DERIVATIVE_GENERATE_JOB_KIND,
  MEDIA_DERIVATIVE_CLEANUP_JOB_KIND,
  ZIP_ARCHIVE_GENERATE_JOB_KIND,
  ZIP_ARCHIVE_CLEANUP_JOB_KIND,
  FILE_TEXT_READ_JOB_KIND,
  FILE_VERSION_RETENTION_JOB_KIND,
  ACCOUNT_DELETE_JOB_KIND,
  BACKUP_RUN_JOB_KIND,
  BACKUP_CHECK_JOB_KIND,
];

export type BackgroundJobStatus = JobStatus;
export type BackgroundJobRecord = Omit<
  Selectable<DB["BackgroundJob"]>,
  "payloadJson" | "progressJson"
> & { payloadJson: unknown; progressJson: unknown };
export type BackgroundJobEventRecord = Selectable<DB["BackgroundJobEvent"]>;
export type WorkerInstanceRecord = Selectable<DB["WorkerInstance"]>;

type JobFilter = ExpressionBuilder<DB, "BackgroundJob">;

const BACKGROUND_JOB_SCHEDULE_RETRY_WINDOW_MS = 5_000;
const MAX_STORED_ERROR_LENGTH = 2000;

const notifyBackgroundJobStateChanged = async (
  client: Db,
  jobId: string | null = null,
) => {
  const sent = sql`
    SELECT pg_notify(${BACKGROUND_JOB_STATE_CHANGED_CHANNEL}, ${jobId ?? ""})
  `.execute(client);
  // The change is already saved, and pages also look by themselves. Inside a
  // transaction nothing is saved after an error, so it has to be reported.
  await (client.isTransaction ? sent : sent.catch(() => undefined));
};

const truncateJobError = (value: string) =>
  value.length > MAX_STORED_ERROR_LENGTH
    ? `${value.slice(0, MAX_STORED_ERROR_LENGTH)}…`
    : value;

// A stopped job can leave a publication journal in charge of the output.
const unownedDerivativeGeneration = sql`
  derivative.status IN ('queued', 'processing')
  AND NOT EXISTS (
    SELECT 1 FROM "BackgroundJob" job
    WHERE job.kind = ${MEDIA_DERIVATIVE_GENERATE_JOB_KIND}
      AND job.status IN ('queued', 'running')
      AND (
        job.id = derivative."generationJobId"
        OR job."dedupeKey" = ${MEDIA_DERIVATIVE_GENERATE_JOB_KIND + ":"}
          || derivative."fileId" || ':' || derivative.kind || ':' || derivative.profile
        OR (job."payloadJson"->>'fileId' = derivative."fileId"
          AND COALESCE(job."payloadJson"->>'kind', 'preview') = derivative.kind)
      )
  )
  AND NOT EXISTS (
    SELECT 1 FROM "StorageMutation" mutation
    WHERE mutation."idempotencyKey" = 'derivative-publish:' || derivative."generationJobId"
      AND mutation.status NOT IN ('succeeded', 'aborted')
  )
  AND NOT EXISTS (
    SELECT 1 FROM "StorageMutationEntity" entity
    JOIN "StorageMutation" mutation ON mutation.id = entity."mutationId"
    WHERE entity."entityType" = 'derivative' AND entity."entityId" = derivative.id
      AND mutation.status NOT IN ('succeeded', 'aborted')
  )
`;

const staleDerivativeData = (now: Date) => sql`
  status = 'stale', error = NULL, "storageKey" = NULL, "sizeBytes" = NULL, "updatedAt" = ${now}
`;

const settleJobDerivatives = async (
  client: Db,
  job: BackgroundJobRecord,
  now: Date,
  error: string | null = null,
) => {
  if (job.kind !== MEDIA_DERIVATIVE_GENERATE_JOB_KIND) return;
  const data =
    error === null
      ? staleDerivativeData(now)
      : sql`status = 'failed', error = ${truncateJobError(error)}, "updatedAt" = ${now}`;
  await sql`
    UPDATE "MediaDerivative" derivative SET ${data}
    WHERE derivative."generationJobId" = ${job.id} AND ${unownedDerivativeGeneration}
  `.execute(client);
};

// Match the scanned version if a newer attempt changes the row while the UPDATE waits.
export const recoverOrphanedDerivativeGenerations = async (now = new Date()) =>
  sql`
    WITH orphan AS MATERIALIZED (
      SELECT derivative.id, derivative."generationJobId", derivative."updatedAt",
        derivative.status, derivative."storageRevision"
      FROM "MediaDerivative" derivative
      WHERE ${unownedDerivativeGeneration}
        AND derivative."updatedAt" < ${new Date(now.getTime() - BACKGROUND_JOB_LEASE_MS)}
    )
    UPDATE "MediaDerivative" derivative SET ${staleDerivativeData(now)}
    FROM orphan
    WHERE derivative.id = orphan.id
      AND derivative."generationJobId" IS NOT DISTINCT FROM orphan."generationJobId"
      AND derivative."updatedAt" = orphan."updatedAt"
      AND derivative.status = orphan.status
      AND derivative."storageRevision" = orphan."storageRevision"
  `.execute(getDb());

const isActive = (eb: JobFilter, now: Date) =>
  eb.or([
    eb("status", "=", "queued"),
    eb.and([
      eb("status", "=", "running"),
      eb.or([
        eb("leaseExpiresAt", ">=", now),
        eb.and([
          eb("leaseExpiresAt", "is", null),
          eb("lockedAt", ">=", staleLockCutoff(now)),
        ]),
      ]),
    ]),
  ]);

const isDue = (eb: JobFilter, now: Date) =>
  eb.or([
    eb.and([eb("status", "=", "queued"), eb("runAt", "<=", now)]),
    leaseRanOut(eb, now),
  ]);

const leaseRanOut = (
  eb: JobFilter,
  now: Date,
  lockCutoff = staleLockCutoff(now),
) =>
  eb.and([
    eb("status", "=", "running"),
    eb.or([
      eb("leaseExpiresAt", "<=", now),
      eb.and([
        eb("leaseExpiresAt", "is", null),
        eb("lockedAt", "<=", lockCutoff),
      ]),
    ]),
  ]);

const staleLockCutoff = (now: Date) =>
  new Date(now.getTime() - BACKGROUND_JOB_LEASE_MS);

const isSmallArchive = sql<boolean>`(
  kind = ${ZIP_ARCHIVE_GENERATE_JOB_KIND} AND priority = ${SMALL_ARCHIVE_PRIORITY}
)`;
const isSmallMedia = sql<boolean>`(
  kind = ${MEDIA_DERIVATIVE_GENERATE_JOB_KIND}
  AND "payloadJson"->>'kind' IN ('thumbnail', 'poster', 'photo')
)`;
// Reading text and copying a backup take hours on a large drive, so each has a
// lane of its own.
const GENERAL_JOB_KINDS = ALL_SUPPORTED_JOB_KINDS.filter(
  (kind) => kind !== FILE_TEXT_READ_JOB_KIND && kind !== BACKUP_RUN_JOB_KIND,
);
const LANE_FILTERS = {
  "small-archive": isSmallArchive,
  "small-media": isSmallMedia,
  text: sql<boolean>`kind = ${FILE_TEXT_READ_JOB_KIND}`,
  // The general lane looks at the drives too, so a long backup is not in the
  // way. This one is all that a Staaash without an owner runs.
  backup: sql<boolean>`kind IN (${BACKUP_RUN_JOB_KIND}, ${BACKUP_CHECK_JOB_KIND})`,
  // The payload may not name a kind. IS NOT TRUE keeps those jobs here.
  general: sql<boolean>`
    kind = ANY(${GENERAL_JOB_KINDS})
    AND NOT ${isSmallArchive} AND ${isSmallMedia} IS NOT TRUE
  `,
} satisfies Record<BackgroundJobLane, unknown>;

const retryDelayMs = (
  attemptCount: number,
  jitterRatio = Math.random() * 0.4 - 0.2,
) => {
  const exponent = Math.max(0, attemptCount - 1);
  const baseDelay = Math.min(
    BACKGROUND_JOB_RETRY_DELAY_MS * 2 ** exponent,
    BACKGROUND_JOB_RETRY_DELAY_MAX_MS,
  );
  return Math.max(1000, Math.round(baseDelay * (1 + jitterRatio)));
};

const isSerializableTransactionConflict = (error: unknown) =>
  ["40001", "40P01"].includes(storageSqlState(error) ?? "");

export const recordBackgroundJobEvent = async ({
  jobId,
  type,
  message = null,
  metadataJson = {},
  workerId = null,
  client = getDb(),
}: {
  jobId: string;
  type: string;
  message?: string | null;
  metadataJson?: Record<string, unknown>;
  workerId?: string | null;
  client?: Db;
}) =>
  client
    .insertInto("BackgroundJobEvent")
    .values({
      jobId,
      type,
      message,
      metadataJson: toJson(metadataJson),
      workerId,
    })
    .returningAll()
    .executeTakeFirstOrThrow();

export const listBackgroundJobEvents = async ({
  jobId,
  limit = 100,
  client = getDb(),
}: {
  jobId: string;
  limit?: number;
  client?: Db;
}) =>
  client
    .selectFrom("BackgroundJobEvent")
    .selectAll()
    .where("jobId", "=", jobId)
    .orderBy("createdAt")
    .limit(Math.min(Math.max(limit, 1), 250))
    .execute();

export const findBackgroundJobById = async ({
  jobId,
  client = getDb(),
}: {
  jobId: string;
  client?: Db;
}) =>
  client
    .selectFrom("BackgroundJob")
    .selectAll()
    .where("id", "=", jobId)
    .executeTakeFirst();

const requireJob = async (client: Db, jobId: string) => {
  const job = await findBackgroundJobById({ jobId, client });
  if (!job) throw new Error(`Background job ${jobId} not found.`);
  return job;
};

export const ensureBackgroundJobScheduled = async ({
  kind,
  runAt,
  payloadJson = {},
  maxAttempts = 5,
  windowEnd = new Date(runAt.getTime() + STAGING_CLEANUP_SCHEDULE_WINDOW_MS),
  dedupeKey = null,
  queueName = DEFAULT_BACKGROUND_JOB_QUEUE,
  priority = 0,
  now = new Date(),
  client = getDb(),
  transaction,
}: {
  kind: SupportedBackgroundJobKind;
  runAt: Date;
  payloadJson?: Record<string, unknown>;
  maxAttempts?: number;
  windowEnd?: Date;
  dedupeKey?: string | null;
  queueName?: string;
  priority?: number;
  now?: Date;
  client?: Db;
  transaction?: Db;
}) => {
  const enqueue = async (tx: Db) => {
    const sameWork = tx
      .selectFrom("BackgroundJob")
      .selectAll()
      .where("kind", "=", kind)
      .where((eb) => isActive(eb, now));
    const existing = await (
      dedupeKey
        ? sameWork.where("dedupeKey", "=", dedupeKey)
        : sameWork
            .where("queueName", "=", queueName)
            .where("runAt", "<=", windowEnd)
    )
      .orderBy("runAt")
      .orderBy("id")
      .limit(1)
      .executeTakeFirst();

    if (existing) {
      return { created: false, job: existing };
    }

    const job = await tx
      .insertInto("BackgroundJob")
      .values({
        kind,
        queueName,
        priority,
        status: "queued",
        payloadJson: toJson(payloadJson),
        progressJson: toJson({}),
        dedupeKey,
        runAt,
        maxAttempts,
      })
      .returningAll()
      .executeTakeFirstOrThrow();

    await tx
      .insertInto("BackgroundJobEvent")
      .values({
        jobId: job.id,
        type: "queued",
        message: "Job queued.",
        metadataJson: toJson({ source: "scheduler" }),
      })
      .execute();
    await notifyBackgroundJobStateChanged(tx, job.id);

    return { created: true, job };
  };
  if (transaction) return enqueue(transaction);

  const retryDeadline = Date.now() + BACKGROUND_JOB_SCHEDULE_RETRY_WINDOW_MS;
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await client
        .transaction()
        .setIsolationLevel("serializable")
        .execute(enqueue);
    } catch (error) {
      const remainingMs = retryDeadline - Date.now();
      if (remainingMs <= 0 || !isSerializableTransactionConflict(error)) {
        throw error;
      }
      // Immediate retries collide again when several previews are requested together.
      await delay(
        Math.min(
          remainingMs,
          (25 + Math.random() * 25) * 2 ** Math.min(attempt, 3),
        ),
      );
      if (Date.now() >= retryDeadline) throw error;
    }
  }
};

export const claimDueBackgroundJob = async ({
  workerId,
  queueName = DEFAULT_BACKGROUND_JOB_QUEUE,
  lane = "general",
  leaseMs = BACKGROUND_JOB_LEASE_MS,
  now = new Date(),
  client = getDb(),
}: {
  workerId: string;
  queueName?: string;
  lane?: BackgroundJobLane;
  leaseMs?: number;
  now?: Date;
  client?: Db;
}) => {
  return client.transaction().execute(async (tx) => {
    const job = await tx
      .selectFrom("BackgroundJob")
      .select(["id", "startedAt"])
      .where(LANE_FILTERS[lane])
      .where("queueName", "=", queueName)
      .where((eb) => isDue(eb, now))
      .orderBy("priority", "desc")
      .orderBy("runAt")
      .orderBy("id")
      .limit(1)
      .executeTakeFirst();

    if (!job) {
      return null;
    }

    const leaseExpiresAt = new Date(now.getTime() + leaseMs);
    const claimed = await tx
      .updateTable("BackgroundJob")
      .set((eb) => ({
        status: "running",
        lockedAt: now,
        lockedBy: workerId,
        leaseExpiresAt,
        startedAt: job.startedAt ?? now,
        timeoutAt: null,
        completedAt: null,
        attemptCount: eb("attemptCount", "+", 1),
      }))
      .where("id", "=", job.id)
      .where((eb) => isDue(eb, now))
      .returningAll()
      .executeTakeFirst();

    if (!claimed) {
      return null;
    }

    await tx
      .updateTable("WorkerInstance")
      .set({ status: "running", currentJobId: job.id, lastHeartbeatAt: now })
      .where("id", "=", workerId)
      .execute();

    await tx
      .insertInto("BackgroundJobEvent")
      .values({
        jobId: job.id,
        type: "claimed",
        message: "Job claimed by worker.",
        workerId,
        metadataJson: toJson({ leaseExpiresAt: leaseExpiresAt.toISOString() }),
      })
      .execute();
    await notifyBackgroundJobStateChanged(tx, job.id);

    return claimed;
  });
};

export const renewBackgroundJobLease = async ({
  jobId,
  workerId,
  leaseMs = BACKGROUND_JOB_LEASE_MS,
  progressJson,
  now = new Date(),
  client = getDb(),
}: {
  jobId: string;
  workerId: string;
  leaseMs?: number;
  progressJson?: Record<string, unknown>;
  now?: Date;
  client?: Db;
}) => {
  const leaseExpiresAt = new Date(now.getTime() + leaseMs);
  const result = await client
    .updateTable("BackgroundJob")
    .set({
      lockedAt: now,
      leaseExpiresAt,
      ...(progressJson ? { progressJson: toJson(progressJson) } : {}),
    })
    .where("id", "=", jobId)
    .where("status", "=", "running")
    .where("lockedBy", "=", workerId)
    .executeTakeFirst();

  if (result.numUpdatedRows !== 1n) {
    throw new Error(`Background job ${jobId} lease could not be renewed.`);
  }

  await client
    .updateTable("WorkerInstance")
    .set({ lastHeartbeatAt: now, currentJobId: jobId, status: "running" })
    .where("id", "=", workerId)
    .execute()
    .catch(() => undefined);

  return leaseExpiresAt;
};

// A worker can only finish the run it still holds.
const finishJob = async (
  client: Db,
  jobId: string,
  workerId: string | undefined,
  now: Date,
  data: {
    status: "succeeded" | "failed";
    lastError: string | null;
    errorCode: string | null;
  },
) => {
  let update = client
    .updateTable("BackgroundJob")
    .set({
      ...data,
      lockedAt: null,
      lockedBy: null,
      leaseExpiresAt: null,
      completedAt: now,
    })
    .where("id", "=", jobId);
  if (workerId)
    update = update
      .where("status", "=", "running")
      .where("lockedBy", "=", workerId);
  const job = await update.returningAll().executeTakeFirst();
  if (!job) {
    throw new Error(
      `Background job ${jobId} could not be marked ${data.status}.`,
    );
  }
  return job;
};

export const markBackgroundJobSucceeded = async ({
  jobId,
  workerId,
  now = new Date(),
  client = getDb(),
}: {
  jobId: string;
  workerId?: string;
  now?: Date;
  client?: Db;
}) => {
  const job = await finishJob(client, jobId, workerId, now, {
    status: "succeeded",
    lastError: null,
    errorCode: null,
  });

  await client
    .insertInto("BackgroundJobEvent")
    .values({
      jobId,
      type: "succeeded",
      message: "Job completed successfully.",
      workerId: workerId ?? null,
      metadataJson: toJson({}),
    })
    .execute();
  await notifyBackgroundJobStateChanged(client, jobId);

  return job;
};

const markBackgroundJobTerminalInTransaction = async ({
  jobId,
  errorMessage,
  errorCode = null,
  workerId,
  now = new Date(),
  client = getDb(),
}: {
  jobId: string;
  errorMessage: string;
  errorCode?: string | null;
  workerId?: string;
  now?: Date;
  client?: Db;
}) => {
  const job = await finishJob(client, jobId, workerId, now, {
    status: "failed",
    lastError: truncateJobError(errorMessage),
    errorCode,
  });

  await client
    .insertInto("BackgroundJobEvent")
    .values({
      jobId,
      type: "failed",
      message: truncateJobError(errorMessage),
      workerId: workerId ?? null,
      metadataJson: toJson({ errorCode, terminal: true }),
    })
    .execute();
  await settleJobDerivatives(client, job, now, errorMessage);
  await notifyBackgroundJobStateChanged(client, jobId);

  return job;
};

export const markBackgroundJobTerminal = (
  input: Parameters<typeof markBackgroundJobTerminalInTransaction>[0],
) =>
  (input.client ?? getDb())
    .transaction()
    .execute((tx) =>
      markBackgroundJobTerminalInTransaction({ ...input, client: tx }),
    );

export const markBackgroundJobFailed = async ({
  jobId,
  errorMessage,
  errorCode = null,
  workerId,
  retryable = true,
  now = new Date(),
  client = getDb(),
}: {
  jobId: string;
  errorMessage: string;
  errorCode?: string | null;
  workerId?: string;
  retryable?: boolean;
  now?: Date;
  client?: Db;
}) => {
  return client.transaction().execute(async (tx) => {
    const job = await requireJob(tx, jobId);

    if (workerId && job.lockedBy !== workerId) {
      throw new Error(`Background job ${jobId} is locked by another worker.`);
    }

    if (!retryable) {
      return markBackgroundJobTerminalInTransaction({
        jobId,
        errorMessage,
        errorCode,
        workerId,
        now,
        client: tx,
      });
    }

    const shouldDeadLetter = job.attemptCount >= job.maxAttempts;
    const nextRunAt = new Date(now.getTime() + retryDelayMs(job.attemptCount));
    // Lease renewals also change updatedAt, so guard the attempt instead.
    const updated = await tx
      .updateTable("BackgroundJob")
      .set({
        status: shouldDeadLetter ? "dead" : "queued",
        runAt: shouldDeadLetter ? job.runAt : nextRunAt,
        lockedAt: null,
        lockedBy: null,
        leaseExpiresAt: null,
        completedAt: shouldDeadLetter ? now : null,
        lastError: truncateJobError(errorMessage),
        errorCode,
      })
      .where("id", "=", jobId)
      .where("status", "=", job.status)
      .where("lockedBy", "=", job.lockedBy)
      .where("attemptCount", "=", job.attemptCount)
      .returningAll()
      .executeTakeFirst();

    if (!updated)
      throw new Error(`Background job ${jobId} changed while failing.`);
    if (shouldDeadLetter)
      await settleJobDerivatives(tx, updated, now, errorMessage);

    await tx
      .insertInto("BackgroundJobEvent")
      .values({
        jobId,
        type: shouldDeadLetter ? "dead" : "retry_scheduled",
        message: truncateJobError(errorMessage),
        workerId: workerId ?? null,
        metadataJson: toJson({
          errorCode,
          nextRunAt: shouldDeadLetter ? null : nextRunAt.toISOString(),
          attemptCount: job.attemptCount,
          maxAttempts: job.maxAttempts,
        }),
      })
      .execute();
    await notifyBackgroundJobStateChanged(tx, jobId);

    return updated;
  });
};

type AdminJobActionInput = {
  jobId: string;
  actorUserId: string;
  now?: Date;
  client?: Db;
};

const runAdminJobAction = (
  {
    jobId,
    actorUserId,
    now = new Date(),
    client = getDb(),
  }: AdminJobActionInput,
  action: {
    from: BackgroundJobStatus[];
    refusal: string;
    allowUnchanged?: boolean;
    data: (now: Date, actorUserId: string) => Updateable<DB["BackgroundJob"]>;
    event: { type: string; message: string };
    after?: (tx: Db, job: BackgroundJobRecord) => Promise<unknown>;
  },
) =>
  client.transaction().execute(async (tx) => {
    const job = await requireJob(tx, jobId);
    if (!action.from.includes(job.status)) {
      if (action.allowUnchanged) return { ...job, actionApplied: false };
      throw new Error(action.refusal);
    }

    const updated = await tx
      .updateTable("BackgroundJob")
      .set(action.data(now, actorUserId))
      .where("id", "=", jobId)
      .where("status", "=", job.status)
      .where("updatedAt", "=", job.updatedAt)
      .returningAll()
      .executeTakeFirst();
    if (!updated) {
      const current = await tx
        .selectFrom("BackgroundJob")
        .selectAll()
        .where("id", "=", jobId)
        .executeTakeFirst();
      if (!current) throw new Error(`Background job ${jobId} not found.`);
      if (action.allowUnchanged) return { ...current, actionApplied: false };
      throw new Error("This job changed. Refresh and try again.");
    }
    await action.after?.(tx, job);
    await tx
      .insertInto("BackgroundJobEvent")
      .values({
        jobId,
        ...action.event,
        metadataJson: toJson({ actorUserId }),
      })
      .execute();
    await notifyBackgroundJobStateChanged(tx, jobId);

    return { ...updated, actionApplied: true };
  });

export const cancelBackgroundJob = (input: AdminJobActionInput) =>
  runAdminJobAction(input, {
    from: ["queued", "running"],
    refusal: "Only queued or running jobs can be cancelled.",
    data: (now, actorUserId) => ({
      status: "cancelled",
      cancelledAt: now,
      cancelledByUserId: actorUserId,
      completedAt: now,
      lockedAt: null,
      lockedBy: null,
      leaseExpiresAt: null,
      lastError: "Cancelled by admin.",
      errorCode: "cancelled",
    }),
    event: { type: "cancelled", message: "Cancelled by admin." },
    after: async (tx, job) => {
      const { archiveId } = (job.payloadJson ?? {}) as { archiveId?: unknown };
      if (
        job.kind === ZIP_ARCHIVE_GENERATE_JOB_KIND &&
        typeof archiveId === "string"
      ) {
        // Keep ZIP_ARCHIVE_STATUS_* values inline because zip-archives.ts imports this module.
        await tx
          .updateTable("ZipArchive")
          .set({ status: "failed", error: "Cancelled by admin." })
          .where("id", "=", archiveId)
          .where("status", "in", ["queued", "processing"])
          .execute();
        return;
      }
      await settleJobDerivatives(tx, job, input.now ?? new Date());
    },
  });

export const retryBackgroundJob = (
  input: AdminJobActionInput & { failedOnly?: boolean },
) =>
  runAdminJobAction(input, {
    from: input.failedOnly
      ? ["failed", "dead"]
      : ["failed", "dead", "cancelled"],
    allowUnchanged: input.failedOnly,
    refusal: "Only failed, dead, or cancelled jobs can be retried.",
    data: (now) => ({
      status: "queued",
      runAt: now,
      lockedAt: null,
      lockedBy: null,
      leaseExpiresAt: null,
      completedAt: null,
      cancelledAt: null,
      cancelledByUserId: null,
      lastError: null,
      errorCode: null,
      progressJson: toJson({}),
    }),
    event: { type: "retry_requested", message: "Retry requested by admin." },
  });

/**
 * An owner has seen a failed job and doesn't want it retried. It stays in
 * history as cancelled for 30 days, so Retry can still bring it back.
 */
export const dismissBackgroundJob = (input: AdminJobActionInput) =>
  runAdminJobAction(input, {
    from: ["failed", "dead"],
    allowUnchanged: true,
    refusal: "Only failed or dead jobs can be dismissed.",
    data: (now, actorUserId) => ({
      status: "cancelled",
      cancelledAt: now,
      cancelledByUserId: actorUserId,
    }),
    event: { type: "dismissed", message: "Dismissed by admin." },
    after: (tx, job) => settleJobDerivatives(tx, job, input.now ?? new Date()),
  });

export const scheduleZipArchiveGenerate = async ({
  archiveId,
  sourceSizeBytes,
  fileCount = 0,
  folderCount = 0,
  now = new Date(),
  client = getDb(),
  transaction,
}: {
  archiveId: string;
  sourceSizeBytes?: bigint;
  fileCount?: number;
  folderCount?: number;
  now?: Date;
  client?: Db;
  transaction?: Db;
}) =>
  ensureBackgroundJobScheduled({
    kind: ZIP_ARCHIVE_GENERATE_JOB_KIND,
    runAt: now,
    payloadJson: { archiveId },
    dedupeKey: `${ZIP_ARCHIVE_GENERATE_JOB_KIND}:${archiveId}`,
    // Keep the default queue so older workers can still drain these jobs.
    priority:
      folderCount === 0 &&
      sourceSizeBytes !== undefined &&
      sourceSizeBytes >= 0n &&
      sourceSizeBytes <= 8n * 1024n * 1024n &&
      fileCount > 0 &&
      fileCount <= 32
        ? SMALL_ARCHIVE_PRIORITY
        : 0,
    now,
    client,
    transaction,
  });

/** What the worker last said about a zip it is packing now. */
export const findZipArchiveProgress = async (
  archiveId: string,
): Promise<unknown> =>
  (
    await getDb()
      .selectFrom("BackgroundJob")
      .select("progressJson")
      .where("kind", "=", ZIP_ARCHIVE_GENERATE_JOB_KIND)
      .where("dedupeKey", "=", `${ZIP_ARCHIVE_GENERATE_JOB_KIND}:${archiveId}`)
      .where("status", "=", "running")
      .executeTakeFirst()
  )?.progressJson ?? null;

export const registerWorkerInstance = async ({
  id,
  hostname,
  pid,
  version = null,
  metadataJson = {},
  now = new Date(),
  client = getDb(),
}: {
  id: string;
  hostname: string;
  pid: number;
  version?: string | null;
  metadataJson?: Record<string, unknown>;
  now?: Date;
  client?: Db;
}) => {
  const worker = await client
    .insertInto("WorkerInstance")
    .values({
      id,
      hostname,
      pid,
      version,
      status: "starting",
      startedAt: now,
      lastHeartbeatAt: now,
      metadataJson: toJson(metadataJson),
    })
    .onConflict((conflict) =>
      conflict.column("id").doUpdateSet({
        hostname,
        pid,
        version,
        status: "starting",
        startedAt: now,
        stoppedAt: null,
        lastHeartbeatAt: now,
        currentJobId: null,
        metadataJson: toJson(metadataJson),
      }),
    )
    .returningAll()
    .executeTakeFirstOrThrow();
  await notifyBackgroundJobStateChanged(client);
  return worker;
};

export const heartbeatWorkerInstance = async ({
  id,
  status = "idle",
  currentJobId = null,
  metadataJson,
  now = new Date(),
  client = getDb(),
}: {
  id: string;
  status?: string;
  currentJobId?: string | null;
  metadataJson?: Record<string, unknown>;
  now?: Date;
  client?: Db;
}) =>
  client
    .updateTable("WorkerInstance")
    .set({
      status,
      currentJobId,
      lastHeartbeatAt: now,
      ...(metadataJson ? { metadataJson: toJson(metadataJson) } : {}),
    })
    .where("id", "=", id)
    .returningAll()
    .executeTakeFirstOrThrow();

export const markWorkerInstanceStopped = async ({
  id,
  now = new Date(),
  client = getDb(),
}: {
  id: string;
  now?: Date;
  client?: Db;
}) => {
  const worker = await client
    .updateTable("WorkerInstance")
    .set({
      status: "stopped",
      stoppedAt: now,
      currentJobId: null,
      lastHeartbeatAt: now,
    })
    .where("id", "=", id)
    .returningAll()
    .executeTakeFirstOrThrow();
  await notifyBackgroundJobStateChanged(client);
  return worker;
};

export const listWorkerInstances = async ({
  limit = 25,
  client = getDb(),
}: { limit?: number; client?: Db } = {}) =>
  client
    .selectFrom("WorkerInstance")
    .selectAll()
    .orderBy("lastHeartbeatAt", "desc")
    .limit(Math.min(Math.max(limit, 1), 100))
    .execute();

const SUCCEEDED_JOB_RETENTION_DAYS = 7;
const CANCELLED_JOB_RETENTION_DAYS = 30;
const JOB_PRUNE_BATCH = 5000;

/**
 * Deletes old succeeded and cancelled runs; their events go with them.
 * Failed and dead runs stay until an owner retries or dismisses them, and the
 * newest finished run of each kind stays so the admin still sees its last run.
 */
export const pruneFinishedJobs = async (db: Db, now = new Date()) => {
  const daysAgo = (days: number) => new Date(now.getTime() - days * 86_400_000);
  const newest = (
    await sql<{ id: string }>`
    SELECT DISTINCT ON (kind) id FROM "BackgroundJob"
     WHERE status IN ('succeeded', 'cancelled')
     ORDER BY kind, "updatedAt" DESC, id DESC`.execute(db)
  ).rows;
  const keep = newest.map((row) => row.id);
  const prunable = sql`
    ((status = 'succeeded' AND "updatedAt" < ${daysAgo(SUCCEEDED_JOB_RETENTION_DAYS)})
      OR (status = 'cancelled' AND "updatedAt" < ${daysAgo(CANCELLED_JOB_RETENTION_DAYS)}))
    AND NOT (id = ANY(${keep}::text[]))`;
  let total = 0;
  // Batches keep the first run on a years-old install from holding one huge delete.
  for (;;) {
    // The outer check runs again on a row a retry just changed, so a run
    // requeued mid-batch is not deleted.
    const count = Number(
      (
        await sql`
      DELETE FROM "BackgroundJob" WHERE ${prunable} AND id IN (
        SELECT id FROM "BackgroundJob" WHERE ${prunable} LIMIT ${JOB_PRUNE_BATCH})`.execute(
          db,
        )
      ).numAffectedRows,
    );
    total += count;
    if (count < JOB_PRUNE_BATCH) return total;
  }
};

export type QueueOperationalSummary = {
  statusCounts: Record<BackgroundJobStatus, number> & { total: number };
  countsByKind: Record<string, Partial<Record<BackgroundJobStatus, number>>>;
  oldestQueuedAgeSeconds: number | null;
  oldestDueQueuedAgeSeconds: number | null;
  nextQueuedRunAt: Date | null;
  staleRunning: number;
  failed: number;
  dead: number;
  workers: WorkerInstanceRecord[];
};

export const getQueueOperationalSummary = async ({
  now = new Date(),
  staleLeaseMs = BACKGROUND_JOB_LEASE_MS,
  client = getDb(),
}: {
  now?: Date;
  staleLeaseMs?: number;
  client?: Db;
} = {}): Promise<QueueOperationalSummary> => {
  const staleCutoff = new Date(now.getTime() - staleLeaseMs);
  const queued = client
    .selectFrom("BackgroundJob")
    .select("runAt")
    .where("status", "=", "queued")
    .orderBy("runAt")
    .limit(1);
  const [
    groups,
    oldestQueued,
    oldestDueQueued,
    nextQueued,
    staleRunning,
    workers,
  ] = await Promise.all([
    client
      .selectFrom("BackgroundJob")
      .select((eb) => ["kind", "status", eb.fn.countAll().as("jobs")])
      .groupBy(["kind", "status"])
      .execute(),
    queued.executeTakeFirst(),
    queued.where("runAt", "<=", now).executeTakeFirst(),
    queued.where("runAt", ">", now).executeTakeFirst(),
    client
      .selectFrom("BackgroundJob")
      .select((eb) => eb.fn.countAll().as("jobs"))
      .where((eb) => leaseRanOut(eb, now, staleCutoff))
      .executeTakeFirstOrThrow(),
    listWorkerInstances({ client }),
  ]);

  const workerStaleAfterMs = staleLeaseMs * 2;
  const workersWithEffectiveStatus = workers.map((worker) => {
    const heartbeatAgeMs = now.getTime() - worker.lastHeartbeatAt.getTime();

    if (heartbeatAgeMs > workerStaleAfterMs) {
      return {
        ...worker,
        status: "stale",
      };
    }

    return worker;
  });

  const statusCounts = {
    queued: 0,
    running: 0,
    succeeded: 0,
    failed: 0,
    dead: 0,
    cancelled: 0,
    total: 0,
  };

  const countsByKind: QueueOperationalSummary["countsByKind"] = {};
  for (const { kind, status, jobs } of groups) {
    const count = Number(jobs);
    statusCounts[status] += count;
    statusCounts.total += count;
    (countsByKind[kind] ??= {})[status] = count;
  }

  return {
    statusCounts,
    countsByKind,
    oldestQueuedAgeSeconds: oldestQueued
      ? Math.max(
          0,
          Math.floor((now.getTime() - oldestQueued.runAt.getTime()) / 1000),
        )
      : null,
    oldestDueQueuedAgeSeconds: oldestDueQueued
      ? Math.max(
          0,
          Math.floor((now.getTime() - oldestDueQueued.runAt.getTime()) / 1000),
        )
      : null,
    nextQueuedRunAt: nextQueued?.runAt ?? null,
    staleRunning: Number(staleRunning.jobs),
    failed: statusCounts.failed,
    dead: statusCounts.dead,
    workers: workersWithEffectiveStatus,
  };
};
