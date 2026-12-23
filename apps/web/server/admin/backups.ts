import {
  backupKeepFreeBytes,
  forgetPlannedBackup,
  listBackupDrives,
  readBackupSettings,
  requestBackupCheck,
  type BackupDriveRecord,
  type BackupSummary,
} from "@staaash/db/backups";
import { getDb } from "@staaash/db/client";
import { BACKUP_CHECK_JOB_KIND, BACKUP_RUN_JOB_KIND } from "@staaash/db/jobs";

import type { BackupSettings } from "@/server/admin/backup-settings";
import { httpError } from "@/server/http/core";

const backupsOn = (drive: BackupDriveRecord) =>
  drive.backupsJson as BackupSummary[];

/** A first backup copies everything. Later ones make their own room. */
const isTooSmall = (drive: BackupDriveRecord) =>
  drive.status === "ready" &&
  backupsOn(drive).length === 0 &&
  drive.neededBytes !== null &&
  drive.freeBytes !== null &&
  drive.totalBytes !== null &&
  drive.neededBytes + backupKeepFreeBytes(drive.totalBytes) > drive.freeBytes;

const getBackupSettings = async (): Promise<
  BackupSettings & { timeZone: string }
> => {
  const saved = await readBackupSettings();
  return {
    schedule: saved.backupSchedule as BackupSettings["schedule"],
    weekdays: saved.backupWeekdays,
    runTime: saved.backupRunTime,
    keepDays: saved.backupKeepDays,
    keepWeeks: saved.backupKeepWeeks,
    keepMonths: saved.backupKeepMonths,
    timeZone: saved.timeZone,
  };
};

type RunProgress = {
  drive?: string;
  copiedBytes?: number;
  totalBytes?: number;
};

/** The run in progress, waiting or planned, and whether drives are looked for. */
const readBackupJobs = async (now: Date) => {
  const jobs = await getDb()
    .selectFrom("BackgroundJob")
    .select([
      "id",
      "kind",
      "status",
      "runAt",
      "attemptCount",
      "progressJson",
      "startedAt",
    ])
    .where("kind", "in", [BACKUP_RUN_JOB_KIND, BACKUP_CHECK_JOB_KIND])
    .where("status", "in", ["queued", "running"])
    .orderBy("runAt")
    .execute();
  const due = jobs.filter(
    ({ status, runAt }) => status === "running" || runAt <= now,
  );
  const runs = jobs.filter(({ kind }) => kind === BACKUP_RUN_JOB_KIND);
  const current = due.find(({ kind }) => kind === BACKUP_RUN_JOB_KIND);
  return {
    isChecking: due.some(({ kind }) => kind === BACKUP_CHECK_JOB_KIND),
    run: current && {
      id: current.id,
      isRunning: current.status === "running",
      progress: (current.progressJson ?? {}) as RunProgress,
    },
    // A failed one tries again after a few minutes, before the next planned one.
    nextRunAt: runs.find((job) => !due.includes(job))?.runAt ?? null,
  };
};

export const getBackupsView = async (now = new Date()) => {
  const [settings, drives, jobs] = await Promise.all([
    getBackupSettings(),
    listBackupDrives(),
    readBackupJobs(now),
  ]);
  return {
    settings,
    ...jobs,
    isWindows: process.platform === "win32",
    drives: drives.map((drive) => ({
      name: drive.name,
      enabled: drive.enabled,
      status: drive.status as
        | "ready"
        | "missing"
        | "unsupported"
        | "unreadable",
      freeBytes: drive.freeBytes,
      totalBytes: drive.totalBytes,
      usedBytes: drive.usedBytes,
      neededBytes: drive.neededBytes,
      keepFreeBytes:
        drive.totalBytes === null
          ? null
          : backupKeepFreeBytes(drive.totalBytes),
      sameDisk: drive.sameDisk,
      tooSmall: isTooSmall(drive),
      lastError: drive.lastError,
      lastFailedAt: drive.lastFailedAt,
      backups: backupsOn(drive),
    })),
  };
};

export const saveBackupSettings = async (settings: Partial<BackupSettings>) => {
  const values = {
    backupSchedule: settings.schedule,
    backupWeekdays: settings.weekdays,
    backupRunTime: settings.runTime,
    backupKeepDays: settings.keepDays,
    backupKeepWeeks: settings.keepWeeks,
    backupKeepMonths: settings.keepMonths,
  };
  await getDb()
    .insertInto("SystemSettings")
    .values({ id: "singleton", ...values })
    .onConflict((conflict) => conflict.column("id").doUpdateSet(values))
    .execute();
  // Not for how many to keep: a backup that is due right now would be skipped.
  if (settings.schedule || settings.weekdays || settings.runTime)
    await forgetPlannedBackup();
};

export const setBackupDrive = async (name: string, enabled: boolean) => {
  const drive = (await listBackupDrives()).find((known) => known.name === name);
  if (!drive)
    throw httpError(404, "BACKUP_DRIVE_NOT_FOUND", "This drive is gone.");
  if (enabled && drive.status !== "ready")
    throw httpError(409, "BACKUP_DRIVE_NOT_READY", "This drive can't be used.");
  if (enabled && isTooSmall(drive))
    throw httpError(
      409,
      "BACKUP_DRIVE_TOO_SMALL",
      "The first backup doesn't fit on this drive.",
    );
  await getDb()
    .updateTable("BackupDrive")
    // An old failure says nothing about a drive that starts fresh.
    .set({ enabled, lastError: null, lastFailedAt: null })
    .where("name", "=", name)
    .execute();
  await forgetPlannedBackup();
  // The worker marks the drive as the one that was picked.
  if (enabled) await requestBackupCheck();
};

/** What the overview says about backups, or null while they are off. */
export const getBackupsStatus = async () => {
  const drives = (await listBackupDrives()).filter(({ enabled }) => enabled);
  if (!drives.length) return null;
  return {
    failing: drives
      .filter(({ status, lastError }) => status !== "ready" || lastError)
      .map(({ name, lastError }) => ({
        name,
        reason: lastError ?? "The drive is not there. Is it plugged in?",
      })),
    /** Files the newest backup of a drive found missing or damaged. */
    fileProblems: Math.max(
      ...drives.map((drive) => backupsOn(drive)[0]?.problems.length ?? 0),
    ),
    lastFinishedAt:
      drives
        .flatMap((drive) => backupsOn(drive)[0]?.finishedAt ?? [])
        .sort()
        .at(-1) ?? null,
  };
};
