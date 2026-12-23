import {
  forgetUnusedBackupDrives,
  listBackupDrives,
  readBackupSettings,
  saveBackupResult,
  saveSeenBackupDrive,
  type BackupDriveRecord,
  type BackupSummary,
} from "@staaash/db/backups";
import type { BackgroundJobRecord } from "@staaash/db/jobs";

import {
  inspectDrive,
  listBackups,
  listDrives,
  setUpDrive,
  type Backup,
  type Drive,
} from "../backup/drives.js";
import { backUpToDrive, measureBackups } from "../backup/run.js";
import { nextWeekdayRunAtUtc } from "../backup/schedule.js";
import { listStoredItems } from "../backup/snapshot.js";
import { getErrorMessage, type JobContext } from "../job-context.js";
import { resolveWorkerVersion } from "../runtime-version.js";
import type { WorkerStoragePaths } from "../storage-maintenance.js";

const PROGRESS_EVERY_MS = 2_000;
const DRIVE_IS_GONE =
  "The drive is not there. Plug it in. If it already is, restart the Staaash worker.";

const toSummary = (backup: Backup) => ({
  name: backup.name,
  finishedAt: backup.finishedAt.toISOString(),
  fileCount: backup.fileCount,
  sizeBytes: backup.sizeBytes,
  addedBytes: backup.addedBytes,
  problems: backup.problems,
});

/** The size of a first backup: every content once. */
const readStoredBytes = async () => {
  const sizes = new Map<string, bigint>();
  for (const {
    storageKey,
    checksum,
    sizeBytes,
    missing,
  } of await listStoredItems())
    if (!missing) sizes.set(checksum ?? storageKey, sizeBytes);
  let bytes = 0n;
  for (const size of sizes.values()) bytes += size;
  return bytes;
};

const lookAt = async (
  drive: Drive,
  storagePaths: WorkerStoragePaths,
  known: BackupDriveRecord | undefined,
  neededBytes: bigint,
) => {
  const seen = await inspectDrive(
    drive,
    storagePaths.filesRoot,
    known?.driveId ?? null,
  );
  if (seen.status !== "ready") {
    await saveSeenBackupDrive({ name: drive.name, ...seen });
    return seen;
  }
  const backups = await listBackups(drive);
  await saveSeenBackupDrive({
    name: drive.name,
    ...seen,
    // Marked as soon as the owner picks it, so that an empty folder is never
    // taken for this drive once it is unplugged.
    ...(known?.enabled &&
      !known.driveId && { driveId: await setUpDrive(drive) }),
    neededBytes,
    backups: backups.map(toSummary),
    // A run measures this. Here only for a drive that came with backups.
    usedBytes: known?.usedBytes ?? (await measureBackups(backups)),
  });
  return seen;
};

/** Looks at every backup folder, so the admin page can show what is there. */
export const handleBackupCheck = async (
  _job: BackgroundJobRecord,
  storagePaths: WorkerStoragePaths,
) => {
  const [drives, records, neededBytes] = await Promise.all([
    listDrives(),
    listBackupDrives(),
    readStoredBytes(),
  ]);
  const known = new Map(records.map((record) => [record.name, record]));
  for (const drive of drives)
    await lookAt(drive, storagePaths, known.get(drive.name), neededBytes).catch(
      (error: unknown) => {
        // One bad drive must not hide the others.
        console.warn("[worker] Could not read a backup drive.", {
          drive: drive.name,
          error: getErrorMessage(error),
        });
        return saveSeenBackupDrive({ name: drive.name, status: "unreadable" });
      },
    );
  const found = new Set(drives.map(({ name }) => name));
  for (const { name, enabled } of records)
    if (enabled && !found.has(name))
      await saveSeenBackupDrive({ name, status: "missing" });
  await forgetUnusedBackupDrives([...found]);
};

const backUp = async (
  drive: Drive,
  record: BackupDriveRecord,
  storagePaths: WorkerStoragePaths,
  context: JobContext,
) => {
  const { status } = await lookAt(
    drive,
    storagePaths,
    record,
    await readStoredBytes(),
  );
  if (status === "missing") throw new Error(DRIVE_IS_GONE);
  if (status !== "ready")
    throw new Error("Staaash cannot write backups to this drive.");

  const settings = await readBackupSettings();
  let reportedAt = 0;
  let reportedAll = false;
  await context.updateProgress({ drive: drive.name });
  const backups = await backUpToDrive({
    drive,
    filesRoot: storagePaths.filesRoot,
    timeZone: settings.timeZone,
    keep: {
      days: settings.backupKeepDays,
      weeks: settings.backupKeepWeeks,
      months: settings.backupKeepMonths,
    },
    appVersion: resolveWorkerVersion(),
    signal: context.signal,
    onProgress: (copiedBytes, totalBytes) => {
      const isLast = copiedBytes >= totalBytes && !reportedAll;
      if (!isLast && Date.now() - reportedAt < PROGRESS_EVERY_MS) return;
      reportedAt = Date.now();
      reportedAll ||= isLast;
      void context
        .updateProgress({ drive: drive.name, copiedBytes, totalBytes })
        .catch(() => undefined);
    },
  });
  await saveSeenBackupDrive({
    name: drive.name,
    status,
    usedBytes: await measureBackups(backups),
  });
};

const PLAIN_ERRORS: Record<string, string> = {
  ENOSPC: "The drive is full.",
  EDQUOT: "The drive is full.",
  EACCES: "Staaash is not allowed to write to this drive.",
  EPERM: "Staaash is not allowed to write to this drive.",
  EROFS: "This drive can only be read. It may be failing.",
  EIO: "The drive stopped answering. It may be unplugged or failing.",
  ENODEV: "The drive stopped answering. It may be unplugged or failing.",
};

const explain = (error: unknown) =>
  PLAIN_ERRORS[(error as NodeJS.ErrnoException).code ?? ""] ??
  getErrorMessage(error);

/** Backs up to each picked drive. One that fails does not stop the others. */
export const handleBackupRun = async (
  job: BackgroundJobRecord,
  storagePaths: WorkerStoragePaths,
  context: JobContext,
) => {
  const drives = new Map(
    (await listDrives()).map((drive) => [drive.name, drive]),
  );
  const failures: string[] = [];
  for (const record of await listBackupDrives()) {
    if (!record.enabled) continue;
    // A retry is only for the drives that failed. One can fail after its backup
    // is complete, while it deletes old ones.
    const [newest] = record.backupsJson as BackupSummary[];
    if (
      !record.lastError &&
      newest &&
      job.startedAt &&
      new Date(newest.finishedAt) > job.startedAt
    )
      continue;
    try {
      const drive = drives.get(record.name);
      if (!drive) throw new Error(DRIVE_IS_GONE);
      await backUp(drive, record, storagePaths, context);
      await saveBackupResult(record.name, null);
      await lookAt(
        drive,
        storagePaths,
        (await listBackupDrives()).find(({ name }) => name === record.name),
        await readStoredBytes(),
      );
    } catch (error) {
      // Staaash is stopping. The next start goes on from here.
      context.signal.throwIfAborted();
      const message = explain(error);
      await saveBackupResult(record.name, message);
      failures.push(`${record.name}: ${message}`);
    }
  }
  if (failures.length) throw new Error(failures.join("\n"));
};

/** When the owner wants the next backup, or null while no drive is picked. */
export const nextBackupRunAt = async (now: Date) => {
  const drives = await listBackupDrives();
  if (!drives.some(({ enabled }) => enabled)) return null;
  const settings = await readBackupSettings();
  return nextWeekdayRunAtUtc({
    timeZone: settings.timeZone,
    localTime: settings.backupRunTime,
    weekdays:
      settings.backupSchedule === "daily" ? null : settings.backupWeekdays,
    now,
  });
};
