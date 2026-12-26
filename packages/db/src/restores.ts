import { type Db, getDb, sql } from "./client";
import {
  BACKUP_CHECK_JOB_KIND,
  BACKUP_RUN_JOB_KIND,
  MEDIA_DERIVATIVE_GENERATE_JOB_KIND,
  RESTORE_RECONCILE_JOB_KIND,
  ZIP_ARCHIVE_GENERATE_JOB_KIND,
  ensureBackgroundJobScheduled,
} from "./jobs";
import {
  ACTIVE_UPLOAD_SESSION_STATUSES,
  UPLOAD_SESSION_STATUS_COMMITTING,
} from "./upload-sessions";

/**
 * A restore replaces every table, so its own state is kept beside them, in a
 * schema that exists only while a restore is asked for. No backup has it.
 */
const SCHEMA = sql.id("staaash_restore");
const STATE = sql.id("staaash_restore", "state");

export type RestoreStep = "copying" | "database" | "finishing";

export type Restore = {
  drive: string;
  backup: string;
  step: RestoreStep;
  copiedBytes: number;
  totalBytes: number | null;
  /** Files whose bytes in the backup are not what was backed up. */
  damagedFiles: number;
  /** Files on the backup's list that are not in its folder. */
  missingFiles: number;
  /** Why it stopped. It goes on when the owner tries again. */
  error: string | null;
  cancelled: boolean;
};

const isRestoreOpen = async (client: Db) =>
  (
    await sql<{ open: boolean }>`
      SELECT to_regclass('staaash_restore.state') IS NOT NULL AS open
    `.execute(client)
  ).rows[0]!.open;

/** A restore can end between two questions, and its table goes with it. */
const noneWhenEnded = (error: unknown) => {
  if ((error as { code?: unknown }).code === "42P01") return { rows: [] };
  throw error;
};

/** The restore that was asked for and is not done yet. */
export const readRestore = async (): Promise<Restore | null> => {
  const db = getDb();
  if (!(await isRestoreOpen(db))) return null;
  const { rows } = await sql<{ restore: Restore }>`
    SELECT restore FROM ${STATE}`
    .execute(db)
    .catch(noneWhenEnded);
  return rows[0]?.restore ?? null;
};

/** Whether somebody uses this Staaash: it was set up, or a restore filled it. */
export const isInUse = async (client: Db = getDb()) => {
  const { rows } = await sql<{ made: boolean }>`
    SELECT to_regclass('public."Instance"') IS NOT NULL AS made`.execute(
    client,
  );
  if (!rows[0]!.made) return false;
  return (
    (
      await sql<{ used: boolean }>`
        SELECT EXISTS (SELECT 1 FROM "Instance")
            OR EXISTS (SELECT 1 FROM "User") AS used`.execute(client)
    ).rows[0]!.used === true
  );
};

/**
 * A restore only ever fills a Staaash nobody uses. "other" when somebody just
 * picked a different backup.
 */
export const startRestore = ({
  drive,
  backup,
}: Pick<Restore, "drive" | "backup">) =>
  getDb()
    .transaction()
    .execute(async (tx) => {
      // Setup writes to this table, so the two never both go through.
      await sql`LOCK TABLE "Instance" IN SHARE ROW EXCLUSIVE MODE`.execute(tx);
      if (await isInUse(tx)) return "in-use" as const;
      const restore: Restore = {
        drive,
        backup,
        step: "copying",
        copiedBytes: 0,
        totalBytes: null,
        damagedFiles: 0,
        missingFiles: 0,
        error: null,
        cancelled: false,
      };
      await sql`CREATE SCHEMA IF NOT EXISTS ${SCHEMA}`.execute(tx);
      await sql`CREATE TABLE IF NOT EXISTS ${STATE} (
        single boolean PRIMARY KEY DEFAULT true CHECK (single),
        restore jsonb NOT NULL
      )`.execute(tx);
      await sql`INSERT INTO ${STATE} (restore) VALUES (${JSON.stringify(restore)}::jsonb)
        ON CONFLICT DO NOTHING`.execute(tx);
      const { rows } = await sql<{ same: boolean }>`
        SELECT restore->>'drive' = ${drive} AND restore->>'backup' = ${backup} AS same
          FROM ${STATE}`.execute(tx);
      return rows[0]!.same ? ("started" as const) : ("other" as const);
    });

/** Throws when a restore is on, so setup cannot start a second drive under it. */
export const refuseWhileRestoring = async (tx: Db, refuse: () => Error) => {
  if (await isRestoreOpen(tx)) throw refuse();
};

/** Saves a change, and returns the restore as it is now. */
export const updateRestore = async (change: Partial<Restore>) =>
  (
    await sql<{ restore: Restore }>`
      UPDATE ${STATE} SET restore = restore || ${JSON.stringify(change)}::jsonb
      RETURNING restore`
      .execute(getDb())
      .catch(noneWhenEnded)
  ).rows[0]?.restore ?? null;

export const retryRestore = () => updateRestore({ error: null });

/** False once the database goes back: from there a restore only goes forward. */
export const cancelRestore = async () =>
  (
    await sql`
      UPDATE ${STATE} SET restore = restore || '{"cancelled": true}'::jsonb
       WHERE restore->>'step' = 'copying'
          OR (restore->>'step' = 'database' AND restore->>'error' IS NOT NULL)
      RETURNING 1`
      .execute(getDb())
      .catch(noneWhenEnded)
  ).rows.length > 0;

export const forgetRestore = () =>
  sql`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`.execute(getDb());

/**
 * Settles what the database remembers of the moment it was backed up, and
 * opens the drive. All of it or nothing, so it runs once.
 */
export const finishRestore = async (now = new Date()) => {
  // The files were checked on the way in. This reads them where they are now
  // and lists what is missing or damaged for the owner.
  await ensureBackgroundJobScheduled({
    kind: RESTORE_RECONCILE_JOB_KIND,
    // The key of the button in Admin, so a click there does not add a second.
    dedupeKey: "restore.reconcile.manual",
    runAt: now,
    windowEnd: now,
    now,
  });
  await getDb()
    .transaction()
    .execute(async (tx) => {
      // A browser that was signed out after the backup must not be back in.
      await tx
        .deleteFrom("Session")
        .where("deviceName", "is", null)
        .where("keyUse", "is", null)
        .execute();
      await tx.deleteFrom("WorkerInstance").execute();
      // Their files are not in a backup. They are made again when needed.
      await tx.deleteFrom("MediaDerivative").execute();
      await tx.deleteFrom("ZipArchive").execute();
      await tx
        .deleteFrom("UploadSession")
        .where((eb) =>
          eb.or([
            eb("status", "in", [...ACTIVE_UPLOAD_SESSION_STATUSES]),
            // Its bytes are gone too. One the journal owns is settled there.
            eb.and([
              eb("status", "=", UPLOAD_SESSION_STATUS_COMMITTING),
              eb("storageMutationId", "is", null),
            ]),
          ]),
        )
        .execute();
      await tx
        .deleteFrom("BackgroundJob")
        .where("kind", "in", [
          BACKUP_CHECK_JOB_KIND,
          BACKUP_RUN_JOB_KIND,
          MEDIA_DERIVATIVE_GENERATE_JOB_KIND,
          ZIP_ARCHIVE_GENERATE_JOB_KIND,
        ])
        .where("status", "in", ["queued", "running"])
        .execute();
      // Desktop apps have seen changes this database does not know. New ones
      // start above all of them, so each app notices that the drive went back
      // in time. The clock is above them: no drive makes 1000 changes a second,
      // and the same backup put back twice still starts at two numbers.
      await tx.deleteFrom("StorageChange").execute();
      await sql`
        UPDATE "Instance" SET "changesStartAt" = setval(
          pg_get_serial_sequence('"StorageChange"', 'seq'),
          greatest(
            (SELECT last_value FROM "StorageChange_seq_seq") + 1,
            ${now.getTime()}::bigint
          )
        )`.execute(tx);
      await sql`DROP SCHEMA ${SCHEMA} CASCADE`.execute(tx);
    });
};
