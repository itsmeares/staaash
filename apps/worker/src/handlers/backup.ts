import {
  forgetUnusedBackupDrives,
  listBackupDrives,
  readBackupSettings,
  saveBackupResult,
  saveSeenBackupDrive,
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
  appVersion: backup.appVersion,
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

const lookNow = async (
  drive: Drive,
  storagePaths: WorkerStoragePaths,
  neededBytes: bigint,
  { backedUp = false } = {},
) => {
  const known = (await listBackupDrives()).find(
    ({ name }) => name === drive.name,
  );
  const seen = await inspectDrive(
    drive,
    storagePaths.filesRoot,
    known?.driveId ?? null,
  );
  if (seen.status !== "ready") {
    // A new Staaash can be filled from a drive that can only be read.
    const backups =
      seen.status === "missing"
        ? undefined
        : await listBackups(drive).catch(() => undefined);
    await saveSeenBackupDrive({
      name: drive.name,
      ...seen,
      backups: backups?.map(toSummary),
    });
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
    // Reads the list of every file, so only after a backup, or for a drive that
    // came with some.
    usedBytes:
      (backedUp ? null : known?.usedBytes) ?? (await measureBackups(backups)),
  });
  return seen;
};

const looks = new Map<string, Promise<unknown>>();
/**
 * Looks at a drive and stores what is there. One look at a time for each drive:
 * one that began before a backup finished must not store its older list last.
 *
 * shortcut: holds within this process, which is the only worker. A second
 * worker would need a lock in the database.
 */
const lookAt = (...args: Parameters<typeof lookNow>) => {
  const [{ name }] = args;
  const look = Promise.resolve(looks.get(name)).then(() => lookNow(...args));
  looks.set(
    name,
    look.catch(() => undefined),
  );
  return look;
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
  for (const drive of drives)
    await lookAt(drive, storagePaths, neededBytes).catch((error: unknown) => {
      // One bad drive must not hide the others.
      console.warn("[worker] Could not read a backup drive.", {
        drive: drive.name,
        error: getErrorMessage(error),
      });
      return saveSeenBackupDrive({ name: drive.name, status: "unreadable" });
    });
  const found = new Set(drives.map(({ name }) => name));
  for (const { name, enabled } of records)
    if (enabled && !found.has(name))
      await saveSeenBackupDrive({ name, status: "missing" });
  await forgetUnusedBackupDrives([...found]);
};

const backUp = async (
  drive: Drive,
  storagePaths: WorkerStoragePaths,
  context: JobContext,
) => {
  const { status } = await lookAt(drive, storagePaths, await readStoredBytes());
  if (status === "missing") throw new Error(DRIVE_IS_GONE);
  if (status !== "ready")
    throw new Error("Staaash cannot write backups to this drive.");

  const { timeZone } = await readBackupSettings();
  let reportedAt = 0;
  let reportedAll = false;
  await context.updateProgress({ drive: drive.name });
  await backUpToDrive({
    drive,
    filesRoot: storagePaths.filesRoot,
    timeZone,
    readKeep: async () => (await readBackupSettings()).backupKeep,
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

/** What the owner reads. Never a path: it may name a file in someone's Locked. */
const explain = (error: unknown, filesRoot: string) => {
  const {
    code = "",
    path: file,
    syscall,
  } = error as Partial<NodeJS.ErrnoException>;
  // Only files that are being backed up are read here.
  if (syscall === "read" || file?.startsWith(filesRoot))
    return `Staaash could not read one of your files (${code}). The disk they are on may be failing.`;
  return (
    PLAIN_ERRORS[code] ??
    (file ? `The drive refused a file (${code}).` : getErrorMessage(error))
  );
};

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
  for (const { name } of await listBackupDrives()) {
    // Read again: it may have been switched off while another drive was filled.
    const record = (await listBackupDrives()).find(
      (drive) => drive.name === name,
    );
    if (!record?.enabled) continue;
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
      await backUp(drive, storagePaths, context);
      await saveBackupResult(record.name, null);
      await lookAt(drive, storagePaths, await readStoredBytes(), {
        backedUp: true,
      });
    } catch (error) {
      // Staaash is stopping. The next start goes on from here.
      context.signal.throwIfAborted();
      console.warn("[worker] A backup failed.", { drive: record.name, error });
      const message = explain(error, storagePaths.filesRoot);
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
    weekdays: settings.backupWeekdays,
    now,
  });
};
