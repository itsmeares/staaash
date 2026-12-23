import { z } from "zod";

import {
  DEFAULT_MAINTENANCE_RUN_TIME,
  DEFAULT_TIME_ZONE,
} from "@staaash/config/time-zone";
import {
  BACKUP_RUN_MAX_ATTEMPTS,
  forgetPlannedBackup,
} from "@staaash/db/backups";
import { FILE_TEXT_READ_MAX_ATTEMPTS } from "@staaash/db/file-text";
import {
  ACCOUNT_DELETE_JOB_KIND,
  BACKUP_CHECK_JOB_KIND,
  BACKUP_RUN_JOB_KIND,
  FILE_TEXT_READ_JOB_KIND,
  FILE_VERSION_RETENTION_JOB_KIND,
  MEDIA_DERIVATIVE_CLEANUP_JOB_KIND,
  MEDIA_DERIVATIVE_GENERATE_JOB_KIND,
  RESTORE_RECONCILE_JOB_KIND,
  STAGING_CLEANUP_JOB_KIND,
  STAGING_CLEANUP_SCHEDULE_WINDOW_MS,
  TRASH_RETENTION_JOB_KIND,
  UPDATE_CHECK_JOB_KIND,
  ZIP_ARCHIVE_CLEANUP_JOB_KIND,
  ZIP_ARCHIVE_GENERATE_JOB_KIND,
  ensureBackgroundJobScheduled,
  type BackgroundJobRecord,
  type SupportedBackgroundJobKind,
} from "@staaash/db/jobs";

import type { WorkerStoragePaths } from "./storage-maintenance.js";
import { handleStagingCleanup } from "./handlers/staging-cleanup.js";
import { handleRestoreReconciliation } from "./handlers/restore-reconciliation.js";
import { handleTrashRetention } from "./handlers/trash-retention.js";
import { handleFileVersionRetention } from "./handlers/file-version-retention.js";
import { handleUpdateCheck } from "./handlers/update-check.js";
import { handleMediaDerivativeGenerate } from "./handlers/media-derivative.js";
import { handleMediaDerivativeCleanup } from "./handlers/media-derivative-cleanup.js";
import { handleZipArchiveGenerate } from "./handlers/zip-archive.js";
import { handleZipArchiveCleanup } from "./handlers/zip-archive-cleanup.js";
import { handleFileTextRead, nextFileTextRunAt } from "./handlers/file-text.js";
import {
  accountDeletePayloadSchema,
  handleAccountDelete,
} from "./handlers/account-delete.js";
import {
  handleBackupCheck,
  handleBackupRun,
  nextBackupRunAt,
} from "./handlers/backup.js";
import type { JobContext } from "./job-context.js";
import { TerminalJobError } from "./job-context.js";
import { nextDailyRunAtUtc, nextDailyWindowEndUtc } from "./scheduling.js";

type JobRegistryEntry = {
  kind: SupportedBackgroundJobKind;
  maxAttempts: number;
  timeoutMs: number;
  cancellable: boolean;
  scheduleEveryMs?: number | (() => Promise<number>);
  scheduleWindowMs?: number | (() => Promise<number>);
  scheduleDaily?: boolean;
  /**
   * Next run time for jobs on their own clock, such as the hourly update check.
   * Null while the job is turned off.
   */
  scheduleNext?: (now: Date) => Promise<Date | null>;
  /** Whether a worker start should run the job right away. */
  runOnStart?: (now: Date) => Promise<boolean>;
  parsePayload: (payloadJson: unknown) => Record<string, unknown>;
  run: (
    job: BackgroundJobRecord,
    storagePaths: WorkerStoragePaths,
    context: JobContext,
  ) => Promise<unknown>;
};

const emptyPayloadSchema = z.record(z.string(), z.unknown()).default({});
const restorePayloadSchema = z
  .object({ triggeredByUserId: z.string().optional() })
  .passthrough();
const derivativePayloadSchema = z.object({
  fileId: z.string().min(1),
  kind: z.enum(["thumbnail", "poster", "preview", "photo"]),
  profile: z.string().min(1),
  reason: z.string().min(1),
});
const zipArchivePayloadSchema = z.object({
  archiveId: z.string().min(1),
});

const parseWith =
  (schema: z.ZodType<Record<string, unknown>>) => (payloadJson: unknown) => {
    const parsed = schema.safeParse(payloadJson ?? {});
    if (!parsed.success) {
      throw new TerminalJobError("Invalid background job payload.", "payload");
    }
    return parsed.data;
  };

const HOUR_MS = 60 * 60 * 1000;
const UPDATE_CHECK_RECENT_MS = 60 * 1000;

const readInstanceTimes = async () => {
  try {
    const { getDb } = await import("@staaash/db/client");
    return await getDb()
      .selectFrom("Instance")
      .select(["createdAt", "lastUpdateCheckAt"])
      .where("id", "=", "singleton")
      .executeTakeFirst();
  } catch {
    return null;
  }
};

/**
 * Hourly, at a point in the hour fixed per install, so many drives do not
 * ask GitHub at the same moment (Immich does the same).
 */
const nextUpdateCheckAt = async (now: Date) => {
  const instance = await readInstanceTimes();
  const offsetMs =
    (((instance?.createdAt.getTime() ?? 0) % 3600_000) + 3600_000) % 3600_000;
  const hourStart = Math.floor(now.getTime() / HOUR_MS) * HOUR_MS;
  const candidate = hourStart + offsetMs;
  return new Date(candidate > now.getTime() ? candidate : candidate + HOUR_MS);
};

/** After an upgrade or restart, check now unless a check ran a moment ago. */
const shouldCheckOnStart = async (now: Date) => {
  const instance = await readInstanceTimes();
  const last = instance?.lastUpdateCheckAt?.getTime();
  return last === undefined || now.getTime() - last > UPDATE_CHECK_RECENT_MS;
};

const getSchedulingSettings = async () => {
  try {
    const { getDb } = await import("@staaash/db/client");
    const db = getDb();
    const settings = await db
      .selectFrom("SystemSettings")
      .selectAll()
      .where("id", "=", "singleton")
      .executeTakeFirst();
    return {
      timeZone: settings?.timeZone ?? DEFAULT_TIME_ZONE,
      maintenanceRunTime:
        settings?.maintenanceRunTime ?? DEFAULT_MAINTENANCE_RUN_TIME,
    };
  } catch {
    return {
      timeZone: DEFAULT_TIME_ZONE,
      maintenanceRunTime: DEFAULT_MAINTENANCE_RUN_TIME,
    };
  }
};

const JOB_REGISTRY: Record<SupportedBackgroundJobKind, JobRegistryEntry> = {
  [STAGING_CLEANUP_JOB_KIND]: {
    kind: STAGING_CLEANUP_JOB_KIND,
    maxAttempts: 5,
    timeoutMs: 10 * 60 * 1000,
    cancellable: false,
    scheduleEveryMs: STAGING_CLEANUP_SCHEDULE_WINDOW_MS,
    scheduleWindowMs: STAGING_CLEANUP_SCHEDULE_WINDOW_MS,
    parsePayload: parseWith(emptyPayloadSchema),
    run: handleStagingCleanup,
  },
  [TRASH_RETENTION_JOB_KIND]: {
    kind: TRASH_RETENTION_JOB_KIND,
    maxAttempts: 5,
    timeoutMs: 60 * 60 * 1000,
    cancellable: false,
    scheduleDaily: true,
    parsePayload: parseWith(emptyPayloadSchema),
    run: async (job) => handleTrashRetention(job),
  },
  [FILE_VERSION_RETENTION_JOB_KIND]: {
    kind: FILE_VERSION_RETENTION_JOB_KIND,
    maxAttempts: 5,
    timeoutMs: 60 * 60 * 1000,
    cancellable: false,
    scheduleDaily: true,
    parsePayload: parseWith(emptyPayloadSchema),
    run: handleFileVersionRetention,
  },
  [UPDATE_CHECK_JOB_KIND]: {
    kind: UPDATE_CHECK_JOB_KIND,
    maxAttempts: 3,
    timeoutMs: 5 * 60 * 1000,
    cancellable: false,
    scheduleNext: nextUpdateCheckAt,
    runOnStart: shouldCheckOnStart,
    parsePayload: parseWith(emptyPayloadSchema),
    run: handleUpdateCheck,
  },
  [RESTORE_RECONCILE_JOB_KIND]: {
    kind: RESTORE_RECONCILE_JOB_KIND,
    maxAttempts: 3,
    timeoutMs: 2 * 60 * 60 * 1000,
    cancellable: false,
    parsePayload: parseWith(restorePayloadSchema),
    run: async (job, storagePaths) =>
      handleRestoreReconciliation(job, storagePaths),
  },
  [MEDIA_DERIVATIVE_GENERATE_JOB_KIND]: {
    kind: MEDIA_DERIVATIVE_GENERATE_JOB_KIND,
    maxAttempts: 3,
    timeoutMs: 6 * 60 * 60 * 1000,
    cancellable: true,
    parsePayload: parseWith(derivativePayloadSchema),
    run: handleMediaDerivativeGenerate,
  },
  [MEDIA_DERIVATIVE_CLEANUP_JOB_KIND]: {
    kind: MEDIA_DERIVATIVE_CLEANUP_JOB_KIND,
    maxAttempts: 5,
    timeoutMs: 60 * 60 * 1000,
    cancellable: false,
    scheduleDaily: true,
    parsePayload: parseWith(emptyPayloadSchema),
    run: handleMediaDerivativeCleanup,
  },
  [ZIP_ARCHIVE_GENERATE_JOB_KIND]: {
    kind: ZIP_ARCHIVE_GENERATE_JOB_KIND,
    maxAttempts: 3,
    timeoutMs: 2 * 60 * 60 * 1000,
    cancellable: false,
    parsePayload: parseWith(zipArchivePayloadSchema),
    run: handleZipArchiveGenerate,
  },
  [ZIP_ARCHIVE_CLEANUP_JOB_KIND]: {
    kind: ZIP_ARCHIVE_CLEANUP_JOB_KIND,
    maxAttempts: 5,
    timeoutMs: 60 * 60 * 1000,
    cancellable: false,
    scheduleDaily: true,
    parsePayload: parseWith(emptyPayloadSchema),
    run: handleZipArchiveCleanup,
  },
  [FILE_TEXT_READ_JOB_KIND]: {
    kind: FILE_TEXT_READ_JOB_KIND,
    maxAttempts: FILE_TEXT_READ_MAX_ATTEMPTS,
    // A run stops itself after 15 minutes and the next one starts at once.
    timeoutMs: 30 * 60 * 1000,
    cancellable: true,
    scheduleNext: nextFileTextRunAt,
    runOnStart: async () => true,
    parsePayload: parseWith(emptyPayloadSchema),
    run: handleFileTextRead,
  },
  [ACCOUNT_DELETE_JOB_KIND]: {
    kind: ACCOUNT_DELETE_JOB_KIND,
    maxAttempts: 10,
    // Reading files the database does not list can take a while.
    timeoutMs: 6 * 60 * 60 * 1000,
    cancellable: false,
    parsePayload: parseWith(accountDeletePayloadSchema),
    run: handleAccountDelete,
  },
  [BACKUP_RUN_JOB_KIND]: {
    kind: BACKUP_RUN_JOB_KIND,
    maxAttempts: BACKUP_RUN_MAX_ATTEMPTS,
    // A first backup of several TB to a slow drive. A stopped one goes on from
    // what it copied.
    timeoutMs: 48 * 60 * 60 * 1000,
    cancellable: true,
    scheduleNext: nextBackupRunAt,
    parsePayload: parseWith(emptyPayloadSchema),
    run: handleBackupRun,
  },
  [BACKUP_CHECK_JOB_KIND]: {
    kind: BACKUP_CHECK_JOB_KIND,
    maxAttempts: 2,
    timeoutMs: 10 * 60 * 1000,
    cancellable: false,
    // Not on a clock, so it does not keep waking a sleeping disk. The admin page
    // asks for one when someone opens it.
    scheduleNext: async () => null,
    runOnStart: async () => true,
    parsePayload: parseWith(emptyPayloadSchema),
    run: handleBackupCheck,
  },
};

/** No job runs longer than this; the runner stops it. */
export const LONGEST_JOB_MS = Math.max(
  ...Object.values(JOB_REGISTRY).map((entry) => entry.timeoutMs),
);

export const getJobRegistryEntry = (kind: string) =>
  JOB_REGISTRY[kind as SupportedBackgroundJobKind] ?? null;

const resolveMaybeAsyncMs = async (value: number | (() => Promise<number>)) =>
  typeof value === "number" ? value : value();

// Each recurring job kind keeps its own schedule rule.
// fallow-ignore-next-line complexity
const resolveSchedule = async (
  entry: JobRegistryEntry,
  now: Date,
  runMissingImmediately: boolean,
) => {
  if (entry.scheduleDaily) {
    const { timeZone, maintenanceRunTime } = await getSchedulingSettings();
    const runAt = runMissingImmediately
      ? now
      : nextDailyRunAtUtc({ timeZone, localTime: maintenanceRunTime, now });
    return {
      runAt,
      windowEnd: nextDailyWindowEndUtc({
        timeZone,
        localTime: maintenanceRunTime,
        runAt,
      }),
    };
  }

  if (entry.scheduleNext) {
    // A start-up run only dedupes against jobs already due, so a queued
    // future run cannot swallow it.
    if (runMissingImmediately && (await entry.runOnStart?.(now))) {
      return { runAt: now, windowEnd: now };
    }
    const runAt = await entry.scheduleNext(now);
    return runAt && { runAt, windowEnd: runAt };
  }

  if (!entry.scheduleEveryMs) return null;

  const intervalMs = await resolveMaybeAsyncMs(entry.scheduleEveryMs);
  const windowMs = entry.scheduleWindowMs
    ? await resolveMaybeAsyncMs(entry.scheduleWindowMs)
    : intervalMs;
  const runAt = runMissingImmediately
    ? now
    : new Date(now.getTime() + intervalMs);

  return {
    runAt,
    windowEnd: new Date(runAt.getTime() + windowMs),
  };
};

export const schedulePeriodicJobs = async (
  now = new Date(),
  { runMissingImmediately = false }: { runMissingImmediately?: boolean } = {},
) => {
  for (const entry of Object.values(JOB_REGISTRY)) {
    const schedule = await resolveSchedule(entry, now, runMissingImmediately);
    if (!schedule) continue;
    if (entry.kind === BACKUP_RUN_JOB_KIND)
      await forgetPlannedBackup(now, schedule.runAt);

    await ensureBackgroundJobScheduled({
      kind: entry.kind,
      runAt: schedule.runAt,
      payloadJson: {},
      maxAttempts: entry.maxAttempts,
      windowEnd: schedule.windowEnd,
      now,
    });
  }
};

export const scheduleNextPeriodicRun = async (
  kind: SupportedBackgroundJobKind,
  now = new Date(),
) => {
  const entry = JOB_REGISTRY[kind];
  const schedule = await resolveSchedule(entry, now, false);
  if (!schedule) return;

  await ensureBackgroundJobScheduled({
    kind,
    runAt: schedule.runAt,
    payloadJson: {},
    maxAttempts: entry.maxAttempts,
    windowEnd: schedule.windowEnd,
    now,
  });
};
