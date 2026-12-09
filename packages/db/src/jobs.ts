import { Prisma, getPrisma } from "./client";
import { setTimeout as delay } from "node:timers/promises";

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

export const DEFAULT_BACKGROUND_JOB_QUEUE = "default";
const SMALL_ARCHIVE_PRIORITY = 1;
export type BackgroundJobLane =
  | "general"
  | "small-archive"
  | "small-media"
  | "text";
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
  | typeof ACCOUNT_DELETE_JOB_KIND;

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
];

export type BackgroundJobStatus =
  | "queued"
  | "running"
  | "succeeded"
  | "failed"
  | "dead"
  | "cancelled";

export type BackgroundJobRecord = {
  id: string;
  kind: string;
  queueName?: string;
  priority?: number;
  status: BackgroundJobStatus;
  payloadJson: unknown;
  progressJson?: unknown;
  dedupeKey: string | null;
  runAt: Date;
  lockedAt: Date | null;
  lockedBy: string | null;
  leaseExpiresAt?: Date | null;
  timeoutAt?: Date | null;
  startedAt?: Date | null;
  completedAt?: Date | null;
  cancelledAt?: Date | null;
  cancelledByUserId?: string | null;
  attemptCount: number;
  maxAttempts: number;
  lastError: string | null;
  errorCode?: string | null;
  createdAt: Date;
  updatedAt: Date;
};

export type BackgroundJobEventRecord = {
  id: string;
  jobId: string;
  type: string;
  message: string | null;
  metadataJson: unknown;
  workerId: string | null;
  createdAt: Date;
};

export type WorkerInstanceRecord = {
  id: string;
  hostname: string;
  pid: number;
  version: string | null;
  startedAt: Date;
  lastHeartbeatAt: Date;
  stoppedAt: Date | null;
  status: string;
  currentJobId: string | null;
  metadataJson: unknown;
  createdAt: Date;
  updatedAt: Date;
};

type BackgroundJobStatusGroup = {
  kind: string;
  status: BackgroundJobStatus;
  _count: { status: number };
};

type BackgroundJobClient = {
  backgroundJob: {
    findFirst(args: object): Promise<BackgroundJobRecord | null>;
    findUnique(args: object): Promise<BackgroundJobRecord | null>;
    findMany(args: object): Promise<BackgroundJobRecord[]>;
    create(args: object): Promise<BackgroundJobRecord>;
    update(args: object): Promise<BackgroundJobRecord>;
    updateMany(args: object): Promise<{ count: number }>;
    count(args?: object): Promise<number>;
    groupBy(args: object): Promise<BackgroundJobStatusGroup[]>;
  };
  backgroundJobEvent: {
    create(args: object): Promise<BackgroundJobEventRecord>;
    findMany(args: object): Promise<BackgroundJobEventRecord[]>;
  };
  $executeRaw: Prisma.TransactionClient["$executeRaw"];
  zipArchive: {
    updateMany(args: object): Promise<{ count: number }>;
  };
  workerInstance: {
    upsert(args: object): Promise<WorkerInstanceRecord>;
    update(args: object): Promise<WorkerInstanceRecord>;
    findMany(args: object): Promise<WorkerInstanceRecord[]>;
  };
  $transaction<T>(
    callback: (tx: BackgroundJobClient) => Promise<T>,
    options?: {
      isolationLevel?: Prisma.TransactionIsolationLevel;
    },
  ): Promise<T>;
  $executeRawUnsafe?(query: string, ...values: unknown[]): Promise<unknown>;
};

const BACKGROUND_JOB_SCHEDULE_RETRY_WINDOW_MS = 5_000;
const MAX_STORED_ERROR_LENGTH = 2000;

const getClient = (client?: BackgroundJobClient) =>
  client ?? (getPrisma() as unknown as BackgroundJobClient);

const notifyBackgroundJobStateChanged = async (
  client: BackgroundJobClient,
  jobId: string | null = null,
) => {
  await client
    .$executeRawUnsafe?.(
      `SELECT pg_notify('${BACKGROUND_JOB_STATE_CHANGED_CHANNEL}', $1)`,
      jobId ?? "",
    )
    .catch(() => undefined);
};

const truncateJobError = (value: string) =>
  value.length > MAX_STORED_ERROR_LENGTH
    ? `${value.slice(0, MAX_STORED_ERROR_LENGTH)}…`
    : value;

// A stopped job can leave a publication journal in charge of the output.
const unownedDerivativeGeneration = Prisma.sql`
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

const staleDerivativeData = (now: Date) => Prisma.sql`
  status = 'stale', error = NULL, "storageKey" = NULL, "sizeBytes" = NULL, "updatedAt" = ${now}
`;

const settleJobDerivatives = async (
  client: BackgroundJobClient,
  job: BackgroundJobRecord,
  now: Date,
  error: string | null = null,
) => {
  if (job.kind !== MEDIA_DERIVATIVE_GENERATE_JOB_KIND) return;
  const data =
    error === null
      ? staleDerivativeData(now)
      : Prisma.sql`status = 'failed', error = ${truncateJobError(error)}, "updatedAt" = ${now}`;
  await client.$executeRaw`
    UPDATE "MediaDerivative" derivative SET ${data}
    WHERE derivative."generationJobId" = ${job.id} AND ${unownedDerivativeGeneration}
  `;
};

// Match the scanned version if a newer attempt changes the row while the UPDATE waits.
export const recoverOrphanedDerivativeGenerations = async (now = new Date()) =>
  getPrisma().$executeRaw`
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
  `;

const buildActiveStatusFilter = (now: Date) => ({
  OR: [
    { status: "queued" },
    {
      status: "running",
      OR: [
        { leaseExpiresAt: { gte: now } },
        {
          leaseExpiresAt: null,
          lockedAt: { gte: new Date(now.getTime() - BACKGROUND_JOB_LEASE_MS) },
        },
      ],
    },
  ],
});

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

export const calculateBackgroundJobRetryDelayMs = retryDelayMs;

const isSerializableTransactionConflict = (error: unknown) => {
  const candidate = error as { code?: string; name?: string; message?: string };
  return (
    candidate.code === "P2034" ||
    candidate.name === "TransactionWriteConflict" ||
    candidate.message?.includes("TransactionWriteConflict") === true
  );
};

export const recordBackgroundJobEvent = async ({
  jobId,
  type,
  message = null,
  metadataJson = {},
  workerId = null,
  client,
}: {
  jobId: string;
  type: string;
  message?: string | null;
  metadataJson?: Record<string, unknown>;
  workerId?: string | null;
  client?: BackgroundJobClient;
}) =>
  getClient(client).backgroundJobEvent.create({
    data: {
      jobId,
      type,
      message,
      metadataJson,
      workerId,
    },
  });

export const listBackgroundJobEvents = async ({
  jobId,
  limit = 100,
  client,
}: {
  jobId: string;
  limit?: number;
  client?: BackgroundJobClient;
}) =>
  getClient(client).backgroundJobEvent.findMany({
    where: { jobId },
    orderBy: { createdAt: "asc" },
    take: Math.min(Math.max(limit, 1), 250),
  });

export const findBackgroundJobById = async ({
  jobId,
  client,
}: {
  jobId: string;
  client?: BackgroundJobClient;
}) => getClient(client).backgroundJob.findUnique({ where: { id: jobId } });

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
  client,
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
  client?: BackgroundJobClient;
  transaction?: Prisma.TransactionClient;
}) => {
  const activeClient = getClient(client);
  const dedupeFilter = dedupeKey
    ? { kind, dedupeKey, ...buildActiveStatusFilter(now) }
    : {
        kind,
        queueName,
        ...buildActiveStatusFilter(now),
        runAt: { lte: windowEnd },
      };

  const enqueue = async (tx: BackgroundJobClient) => {
    const existing = await tx.backgroundJob.findFirst({
      where: dedupeFilter,
      orderBy: [{ runAt: "asc" }, { id: "asc" }],
    });

    if (existing) {
      return { created: false, job: existing };
    }

    const job = await tx.backgroundJob.create({
      data: {
        kind,
        queueName,
        priority,
        status: "queued",
        payloadJson,
        progressJson: {},
        dedupeKey,
        runAt,
        maxAttempts,
      },
    });

    await tx.backgroundJobEvent.create({
      data: {
        jobId: job.id,
        type: "queued",
        message: "Job queued.",
        metadataJson: { source: "scheduler" },
      },
    });
    await notifyBackgroundJobStateChanged(tx, job.id);

    return { created: true, job };
  };
  if (transaction)
    return enqueue(transaction as unknown as BackgroundJobClient);

  const retryDeadline = Date.now() + BACKGROUND_JOB_SCHEDULE_RETRY_WINDOW_MS;
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await activeClient.$transaction(enqueue, {
        isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
      });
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
  client,
}: {
  workerId: string;
  queueName?: string;
  lane?: BackgroundJobLane;
  leaseMs?: number;
  now?: Date;
  client?: BackgroundJobClient;
}) => {
  const activeClient = getClient(client);

  return activeClient.$transaction(async (tx) => {
    const staleLeaseCutoff = new Date(now.getTime() - BACKGROUND_JOB_LEASE_MS);
    const smallArchive = {
      kind: ZIP_ARCHIVE_GENERATE_JOB_KIND,
      priority: SMALL_ARCHIVE_PRIORITY,
    };
    const smallMedia = {
      kind: MEDIA_DERIVATIVE_GENERATE_JOB_KIND,
      AND: [
        {
          OR: ["thumbnail", "poster", "photo"].map((kind) => ({
            payloadJson: { path: ["kind"], equals: kind },
          })),
        },
      ],
    };
    const job = await tx.backgroundJob.findFirst({
      where: {
        ...(lane === "small-archive"
          ? smallArchive
          : lane === "small-media"
            ? smallMedia
            : lane === "text"
              ? { kind: FILE_TEXT_READ_JOB_KIND }
              : {
                  // Reading text takes hours on a new drive, so it has its own lane.
                  kind: {
                    in: ALL_SUPPORTED_JOB_KINDS.filter(
                      (kind) => kind !== FILE_TEXT_READ_JOB_KIND,
                    ),
                  },
                  NOT: smallArchive,
                  // A missing JSON key does not satisfy NOT in PostgreSQL.
                  AND: [
                    {
                      OR: [
                        { NOT: smallMedia },
                        {
                          payloadJson: {
                            path: ["kind"],
                            equals: Prisma.AnyNull,
                          },
                        },
                      ],
                    },
                  ],
                }),
        queueName,
        OR: [
          { status: "queued", runAt: { lte: now } },
          { status: "running", leaseExpiresAt: { lte: now } },
          {
            status: "running",
            leaseExpiresAt: null,
            lockedAt: { lte: staleLeaseCutoff },
          },
        ],
      },
      orderBy: [{ priority: "desc" }, { runAt: "asc" }, { id: "asc" }],
    } as object);

    if (!job) {
      return null;
    }

    const leaseExpiresAt = new Date(now.getTime() + leaseMs);
    const claimResult = await tx.backgroundJob.updateMany({
      where: {
        id: job.id,
        OR: [
          { status: "queued", runAt: { lte: now } },
          { status: "running", leaseExpiresAt: { lte: now } },
          {
            status: "running",
            leaseExpiresAt: null,
            lockedAt: { lte: staleLeaseCutoff },
          },
        ],
      },
      data: {
        status: "running",
        lockedAt: now,
        lockedBy: workerId,
        leaseExpiresAt,
        startedAt: job.startedAt ?? now,
        timeoutAt: null,
        completedAt: null,
        attemptCount: { increment: 1 },
      },
    } as object);

    if (claimResult.count !== 1) {
      return null;
    }

    await tx.workerInstance
      .update({
        where: { id: workerId },
        data: {
          status: "running",
          currentJobId: job.id,
          lastHeartbeatAt: now,
        },
      })
      .catch(() => null as never);

    await tx.backgroundJobEvent.create({
      data: {
        jobId: job.id,
        type: "claimed",
        message: "Job claimed by worker.",
        workerId,
        metadataJson: { leaseExpiresAt: leaseExpiresAt.toISOString() },
      },
    });
    await notifyBackgroundJobStateChanged(tx, job.id);

    return tx.backgroundJob.findUnique({ where: { id: job.id } });
  });
};

export const renewBackgroundJobLease = async ({
  jobId,
  workerId,
  leaseMs = BACKGROUND_JOB_LEASE_MS,
  progressJson,
  now = new Date(),
  client,
}: {
  jobId: string;
  workerId: string;
  leaseMs?: number;
  progressJson?: Record<string, unknown>;
  now?: Date;
  client?: BackgroundJobClient;
}) => {
  const leaseExpiresAt = new Date(now.getTime() + leaseMs);
  const activeClient = getClient(client);
  const result = await activeClient.backgroundJob.updateMany({
    where: {
      id: jobId,
      status: "running",
      lockedBy: workerId,
    },
    data: {
      lockedAt: now,
      leaseExpiresAt,
      ...(progressJson ? { progressJson } : {}),
    },
  } as object);

  if (result.count !== 1) {
    throw new Error(`Background job ${jobId} lease could not be renewed.`);
  }

  await activeClient.workerInstance
    .update({
      where: { id: workerId },
      data: { lastHeartbeatAt: now, currentJobId: jobId, status: "running" },
    })
    .catch(() => null as never);

  return leaseExpiresAt;
};

// A worker can only finish the run it still holds.
const finishJob = async (
  client: BackgroundJobClient,
  jobId: string,
  workerId: string | undefined,
  now: Date,
  data: {
    status: "succeeded" | "failed";
    lastError: string | null;
    errorCode: string | null;
  },
) => {
  const result = await client.backgroundJob.updateMany({
    where: workerId
      ? { id: jobId, status: "running", lockedBy: workerId }
      : { id: jobId },
    data: {
      ...data,
      lockedAt: null,
      lockedBy: null,
      leaseExpiresAt: null,
      completedAt: now,
    },
  });
  if (result.count !== 1) {
    throw new Error(
      `Background job ${jobId} could not be marked ${data.status}.`,
    );
  }
};

export const markBackgroundJobSucceeded = async ({
  jobId,
  workerId,
  now = new Date(),
  client,
}: {
  jobId: string;
  workerId?: string;
  now?: Date;
  client?: BackgroundJobClient;
}) => {
  const activeClient = getClient(client);
  await finishJob(activeClient, jobId, workerId, now, {
    status: "succeeded",
    lastError: null,
    errorCode: null,
  });

  await activeClient.backgroundJobEvent.create({
    data: {
      jobId,
      type: "succeeded",
      message: "Job completed successfully.",
      workerId: workerId ?? null,
      metadataJson: {},
    },
  });
  await notifyBackgroundJobStateChanged(activeClient, jobId);

  return activeClient.backgroundJob.findUnique({ where: { id: jobId } });
};

const markBackgroundJobTerminalInTransaction = async ({
  jobId,
  errorMessage,
  errorCode = null,
  workerId,
  now = new Date(),
  client,
}: {
  jobId: string;
  errorMessage: string;
  errorCode?: string | null;
  workerId?: string;
  now?: Date;
  client?: BackgroundJobClient;
}) => {
  const activeClient = getClient(client);
  await finishJob(activeClient, jobId, workerId, now, {
    status: "failed",
    lastError: truncateJobError(errorMessage),
    errorCode,
  });

  await activeClient.backgroundJobEvent.create({
    data: {
      jobId,
      type: "failed",
      message: truncateJobError(errorMessage),
      workerId: workerId ?? null,
      metadataJson: { errorCode, terminal: true },
    },
  });
  const updated = await activeClient.backgroundJob.findUnique({
    where: { id: jobId },
  });
  if (updated)
    await settleJobDerivatives(activeClient, updated, now, errorMessage);
  await notifyBackgroundJobStateChanged(activeClient, jobId);

  return updated;
};

export const markBackgroundJobTerminal = (
  input: Parameters<typeof markBackgroundJobTerminalInTransaction>[0],
) =>
  getClient(input.client).$transaction((tx) =>
    markBackgroundJobTerminalInTransaction({ ...input, client: tx }),
  );

export const markBackgroundJobFailed = async ({
  jobId,
  errorMessage,
  errorCode = null,
  workerId,
  retryable = true,
  now = new Date(),
  client,
}: {
  jobId: string;
  errorMessage: string;
  errorCode?: string | null;
  workerId?: string;
  retryable?: boolean;
  now?: Date;
  client?: BackgroundJobClient;
}) => {
  const activeClient = getClient(client);

  return activeClient.$transaction(async (tx) => {
    const job = await tx.backgroundJob.findUnique({ where: { id: jobId } });

    if (!job) {
      throw new Error(`Background job ${jobId} not found.`);
    }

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
    const result = await tx.backgroundJob.updateMany({
      where: {
        id: jobId,
        status: job.status,
        lockedBy: job.lockedBy,
        attemptCount: job.attemptCount,
      },
      data: {
        status: shouldDeadLetter ? "dead" : "queued",
        runAt: shouldDeadLetter ? job.runAt : nextRunAt,
        lockedAt: null,
        lockedBy: null,
        leaseExpiresAt: null,
        completedAt: shouldDeadLetter ? now : null,
        lastError: truncateJobError(errorMessage),
        errorCode,
      },
    });

    if (result.count !== 1)
      throw new Error(`Background job ${jobId} changed while failing.`);
    const updated = await tx.backgroundJob.findUnique({ where: { id: jobId } });
    if (shouldDeadLetter && updated)
      await settleJobDerivatives(tx, updated, now, errorMessage);

    await tx.backgroundJobEvent.create({
      data: {
        jobId,
        type: shouldDeadLetter ? "dead" : "retry_scheduled",
        message: truncateJobError(errorMessage),
        workerId: workerId ?? null,
        metadataJson: {
          errorCode,
          nextRunAt: shouldDeadLetter ? null : nextRunAt.toISOString(),
          attemptCount: job.attemptCount,
          maxAttempts: job.maxAttempts,
        },
      },
    });
    await notifyBackgroundJobStateChanged(tx, jobId);

    return updated;
  });
};

type AdminJobActionInput = {
  jobId: string;
  actorUserId: string;
  now?: Date;
  client?: BackgroundJobClient;
};

const runAdminJobAction = (
  { jobId, actorUserId, now = new Date(), client }: AdminJobActionInput,
  action: {
    from: BackgroundJobStatus[];
    refusal: string;
    allowUnchanged?: boolean;
    data: (now: Date, actorUserId: string) => object;
    event: { type: string; message: string };
    after?: (
      tx: BackgroundJobClient,
      job: BackgroundJobRecord,
    ) => Promise<unknown>;
  },
) =>
  getClient(client).$transaction(async (tx) => {
    const job = await tx.backgroundJob.findUnique({ where: { id: jobId } });
    if (!job) throw new Error(`Background job ${jobId} not found.`);
    if (!action.from.includes(job.status)) {
      if (action.allowUnchanged) return { ...job, actionApplied: false };
      throw new Error(action.refusal);
    }

    const result = await tx.backgroundJob.updateMany({
      where: { id: jobId, status: job.status, updatedAt: job.updatedAt },
      data: action.data(now, actorUserId),
    });
    const updated = await tx.backgroundJob.findUnique({ where: { id: jobId } });
    if (!updated) throw new Error(`Background job ${jobId} not found.`);
    if (result.count === 0) {
      if (action.allowUnchanged) return { ...updated, actionApplied: false };
      throw new Error("This job changed. Refresh and try again.");
    }
    await action.after?.(tx, job);
    await tx.backgroundJobEvent.create({
      data: { jobId, ...action.event, metadataJson: { actorUserId } },
    });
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
        await tx.zipArchive.updateMany({
          where: {
            id: archiveId,
            status: {
              in: ["queued", "processing"],
            },
          },
          data: {
            status: "failed",
            error: "Cancelled by admin.",
          },
        });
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
      progressJson: {},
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
  client,
  transaction,
}: {
  archiveId: string;
  sourceSizeBytes?: bigint;
  fileCount?: number;
  folderCount?: number;
  now?: Date;
  client?: BackgroundJobClient;
  transaction?: Prisma.TransactionClient;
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

export const registerWorkerInstance = async ({
  id,
  hostname,
  pid,
  version = null,
  metadataJson = {},
  now = new Date(),
  client,
}: {
  id: string;
  hostname: string;
  pid: number;
  version?: string | null;
  metadataJson?: Record<string, unknown>;
  now?: Date;
  client?: BackgroundJobClient;
}) => {
  const activeClient = getClient(client);
  const worker = await activeClient.workerInstance.upsert({
    where: { id },
    create: {
      id,
      hostname,
      pid,
      version,
      status: "starting",
      startedAt: now,
      lastHeartbeatAt: now,
      metadataJson,
    },
    update: {
      hostname,
      pid,
      version,
      status: "starting",
      startedAt: now,
      stoppedAt: null,
      lastHeartbeatAt: now,
      currentJobId: null,
      metadataJson,
    },
  });
  await notifyBackgroundJobStateChanged(activeClient);
  return worker;
};

export const heartbeatWorkerInstance = async ({
  id,
  status = "idle",
  currentJobId = null,
  metadataJson,
  now = new Date(),
  client,
}: {
  id: string;
  status?: string;
  currentJobId?: string | null;
  metadataJson?: Record<string, unknown>;
  now?: Date;
  client?: BackgroundJobClient;
}) =>
  getClient(client).workerInstance.update({
    where: { id },
    data: {
      status,
      currentJobId,
      lastHeartbeatAt: now,
      ...(metadataJson ? { metadataJson } : {}),
    },
  });

export const markWorkerInstanceStopped = async ({
  id,
  now = new Date(),
  client,
}: {
  id: string;
  now?: Date;
  client?: BackgroundJobClient;
}) => {
  const activeClient = getClient(client);
  const worker = await activeClient.workerInstance.update({
    where: { id },
    data: {
      status: "stopped",
      stoppedAt: now,
      currentJobId: null,
      lastHeartbeatAt: now,
    },
  });
  await notifyBackgroundJobStateChanged(activeClient);
  return worker;
};

export const listWorkerInstances = async ({
  limit = 25,
  client,
}: { limit?: number; client?: BackgroundJobClient } = {}) =>
  getClient(client).workerInstance.findMany({
    orderBy: { lastHeartbeatAt: "desc" },
    take: Math.min(Math.max(limit, 1), 100),
  });

const SUCCEEDED_JOB_RETENTION_DAYS = 7;
const CANCELLED_JOB_RETENTION_DAYS = 30;
const JOB_PRUNE_BATCH = 5000;

/**
 * Deletes old succeeded and cancelled runs; their events go with them.
 * Failed and dead runs stay until an owner retries or dismisses them, and the
 * newest finished run of each kind stays so the admin still sees its last run.
 */
export const pruneFinishedJobs = async (
  db: Pick<Prisma.TransactionClient, "$queryRaw" | "$executeRaw">,
  now = new Date(),
) => {
  const daysAgo = (days: number) => new Date(now.getTime() - days * 86_400_000);
  const newest = await db.$queryRaw<{ id: string }[]>`
    SELECT DISTINCT ON (kind) id FROM "BackgroundJob"
     WHERE status IN ('succeeded', 'cancelled')
     ORDER BY kind, "updatedAt" DESC, id DESC`;
  const keep = newest.map((row) => row.id);
  const prunable = Prisma.sql`
    ((status = 'succeeded' AND "updatedAt" < ${daysAgo(SUCCEEDED_JOB_RETENTION_DAYS)})
      OR (status = 'cancelled' AND "updatedAt" < ${daysAgo(CANCELLED_JOB_RETENTION_DAYS)}))
    AND NOT (id = ANY(${keep}::text[]))`;
  let total = 0;
  // Batches keep the first run on a years-old install from holding one huge delete.
  for (;;) {
    // The outer check runs again on a row a retry just changed, so a run
    // requeued mid-batch is not deleted.
    const count = await db.$executeRaw`
      DELETE FROM "BackgroundJob" WHERE ${prunable} AND id IN (
        SELECT id FROM "BackgroundJob" WHERE ${prunable} LIMIT ${JOB_PRUNE_BATCH})`;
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
  client,
}: {
  now?: Date;
  staleLeaseMs?: number;
  client?: BackgroundJobClient;
} = {}): Promise<QueueOperationalSummary> => {
  const activeClient = getClient(client);
  const staleCutoff = new Date(now.getTime() - staleLeaseMs);
  const [
    groups,
    oldestQueued,
    oldestDueQueued,
    nextQueued,
    staleRunning,
    workers,
  ] = await Promise.all([
    activeClient.backgroundJob.groupBy({
      by: ["kind", "status"],
      _count: { status: true },
    }),
    activeClient.backgroundJob.findFirst({
      where: { status: "queued" },
      orderBy: { runAt: "asc" },
    }),
    activeClient.backgroundJob.findFirst({
      where: { status: "queued", runAt: { lte: now } },
      orderBy: { runAt: "asc" },
    }),
    activeClient.backgroundJob.findFirst({
      where: { status: "queued", runAt: { gt: now } },
      orderBy: { runAt: "asc" },
    }),
    activeClient.backgroundJob.count({
      where: {
        status: "running",
        OR: [
          { leaseExpiresAt: { lte: now } },
          { leaseExpiresAt: null, lockedAt: { lte: staleCutoff } },
        ],
      },
    }),
    listWorkerInstances({ client: activeClient }),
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
  for (const { kind, status, _count } of groups) {
    statusCounts[status] += _count.status;
    statusCounts.total += _count.status;
    (countsByKind[kind] ??= {})[status] = _count.status;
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
    staleRunning,
    failed: statusCounts.failed,
    dead: statusCounts.dead,
    workers: workersWithEffectiveStatus,
  };
};
