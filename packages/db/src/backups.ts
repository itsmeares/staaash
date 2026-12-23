import { getDb, sql, toJson } from "./client";
import {
  BACKUP_CHECK_JOB_KIND,
  BACKUP_RUN_JOB_KIND,
  ensureBackgroundJobScheduled,
} from "./jobs";

/** One finished backup, as the admin page shows it. */
export type BackupSummary = {
  name: string;
  finishedAt: string;
  fileCount: number;
  sizeBytes: number;
  addedBytes: number;
  problems: string[];
};

export const BACKUP_RUN_MAX_ATTEMPTS = 3;
const MOST_KEPT_FREE_BYTES = 25n * 1024n ** 3n;
/**
 * Never fill a drive to the brim: other things may live on it too. 25 GB, or a
 * tenth of a drive that is small.
 */
export const backupKeepFreeBytes = (totalBytes: bigint) =>
  totalBytes / 10n < MOST_KEPT_FREE_BYTES
    ? totalBytes / 10n
    : MOST_KEPT_FREE_BYTES;

export const readBackupSettings = async () => {
  const settings = await getDb()
    .selectFrom("SystemSettings")
    .select([
      "timeZone",
      "backupSchedule",
      "backupWeekdays",
      "backupRunTime",
      "backupKeepDays",
      "backupKeepWeeks",
      "backupKeepMonths",
    ])
    .where("id", "=", "singleton")
    .executeTakeFirst();
  return (
    settings ?? {
      timeZone: "UTC",
      backupSchedule: "daily",
      backupWeekdays: [1],
      backupRunTime: "03:00",
      backupKeepDays: 7,
      backupKeepWeeks: 4,
      backupKeepMonths: 6,
    }
  );
};

export const listBackupDrives = () =>
  getDb().selectFrom("BackupDrive").selectAll().orderBy("name").execute();

export type BackupDriveRecord = Awaited<
  ReturnType<typeof listBackupDrives>
>[number];

type SeenDrive = Pick<BackupDriveRecord, "name" | "status"> &
  Partial<
    Pick<
      BackupDriveRecord,
      | "driveId"
      | "freeBytes"
      | "totalBytes"
      | "usedBytes"
      | "neededBytes"
      | "sameDisk"
    >
  > & { backups?: BackupSummary[] };

/** Stores what the worker saw. An unplugged drive keeps what was known of it. */
export const saveSeenBackupDrive = async ({ backups, ...seen }: SeenDrive) => {
  const values = {
    ...seen,
    checkedAt: new Date(),
    ...(backups && { backupsJson: toJson(backups) }),
  };
  await getDb()
    .insertInto("BackupDrive")
    .values(values)
    .onConflict((conflict) => conflict.column("name").doUpdateSet(values))
    .execute();
};

export const saveBackupResult = (name: string, error: string | null) =>
  getDb()
    .updateTable("BackupDrive")
    .set({ lastError: error, lastFailedAt: error === null ? null : new Date() })
    .where("name", "=", name)
    .execute();

/** Drops folders that are gone from the settings and were never picked. */
export const forgetUnusedBackupDrives = (names: string[]) =>
  getDb()
    .deleteFrom("BackupDrive")
    .where("enabled", "=", false)
    .where(sql<boolean>`NOT (name = ANY(${names}::text[]))`)
    .execute();

/**
 * Lets the worker plan the next backup again, after the schedule changed. The
 * worker calls it too, with the time it wants: it may have read the old
 * schedule just before a change and planned by it just after.
 *
 * What is still to come is asked of the database at that moment. The worker's
 * own time is from before it looked at other jobs, and a backup that the owner
 * started meanwhile is not a plan.
 */
export const forgetPlannedBackup = (exceptAt?: Date) =>
  getDb()
    .deleteFrom("BackgroundJob")
    .$if(exceptAt !== undefined, (query) =>
      query.where("runAt", "<>", exceptAt!),
    )
    .where("kind", "=", BACKUP_RUN_JOB_KIND)
    .where("status", "=", "queued")
    .where("attemptCount", "=", 0)
    .where("runAt", ">", sql<Date>`now()`)
    .execute();

export const requestBackupRun = (now = new Date()) =>
  ensureBackgroundJobScheduled({
    kind: BACKUP_RUN_JOB_KIND,
    runAt: now,
    windowEnd: now,
    maxAttempts: BACKUP_RUN_MAX_ATTEMPTS,
    now,
  });

export const requestBackupCheck = (now = new Date()) =>
  ensureBackgroundJobScheduled({
    kind: BACKUP_CHECK_JOB_KIND,
    runAt: now,
    windowEnd: now,
    maxAttempts: 2,
    now,
  });
