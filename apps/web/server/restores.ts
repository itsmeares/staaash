import {
  listBackupDrives,
  requestBackupCheck,
  type BackupSummary,
} from "@staaash/db/backups";
import { compareSemanticVersions } from "@staaash/config";
import { getDb } from "@staaash/db/client";
import { BACKUP_CHECK_JOB_KIND } from "@staaash/db/jobs";
import {
  cancelRestore as cancel,
  isInUse,
  readRestore,
  retryRestore as retry,
  startRestore as start,
} from "@staaash/db/restores";

import { resolveAppVersion } from "@/server/app-version";
import { httpError } from "@/server/http/core";
import { closeForRestore, isRestoring } from "@/server/startup";

const isTooNew = ({ appVersion }: BackupSummary) => {
  const version = resolveAppVersion();
  return (
    !!appVersion &&
    !!version &&
    compareSemanticVersions(appVersion, version) > 0
  );
};

/** The backups a new Staaash could be filled with, newest first. */
export const getFoundBackups = async () => {
  const [drives, check] = await Promise.all([
    listBackupDrives(),
    getDb()
      .selectFrom("BackgroundJob")
      .select("status")
      .where("kind", "=", BACKUP_CHECK_JOB_KIND)
      .orderBy("createdAt", "desc")
      .limit(1)
      .executeTakeFirst(),
  ]);
  return {
    // Before the worker's first look there is nothing to say about the drives.
    isLooking: !check || ["queued", "running"].includes(check.status),
    isWindows: process.platform === "win32",
    drives: drives
      .filter(({ status }) => status === "ready")
      .map(({ name }) => name),
    backups: drives
      .flatMap((drive) =>
        (drive.backupsJson as BackupSummary[]).map((backup) => ({
          drive: drive.name,
          name: backup.name,
          finishedAt: backup.finishedAt,
          fileCount: backup.fileCount,
          sizeBytes: backup.sizeBytes,
          appVersion: backup.appVersion,
          isTooNew: isTooNew(backup),
        })),
      )
      .sort((a, b) => b.finishedAt.localeCompare(a.finishedAt)),
  };
};

/** What the page shows while the drive is closed. No file names: anyone sees it. */
export const getRestoreView = async () => {
  const restore = await readRestore();
  return (
    restore && {
      step: restore.step,
      copiedBytes: restore.copiedBytes,
      totalBytes: restore.totalBytes,
      brokenFiles: restore.damagedFiles + restore.missingFiles,
      error: restore.error,
      canStop:
        restore.step === "copying" ||
        (restore.step === "database" && restore.error !== null),
      isStopping: restore.cancelled,
    }
  );
};

export const startRestore = async (wanted: {
  drive: string;
  backup: string;
}) => {
  const { backups } = await getFoundBackups();
  const found = backups.find(
    ({ drive, name }) => drive === wanted.drive && name === wanted.backup,
  );
  if (!found)
    throw httpError(
      404,
      "BACKUP_NOT_FOUND",
      "This backup is not there anymore.",
    );
  if (found.isTooNew)
    throw httpError(
      409,
      "BACKUP_TOO_NEW",
      `Staaash ${found.appVersion} made this backup. Update this one first.`,
    );
  const answer = await start(wanted);
  if (answer === "in-use")
    throw httpError(
      409,
      "SETUP_ALREADY_COMPLETED",
      "This Staaash is already in use. Restore into a new one.",
    );
  if (answer === "other")
    throw httpError(
      409,
      "RESTORE_RUNNING",
      "Another backup is already being restored.",
    );
  closeForRestore();
};

const refuseUnlessRestoring = async () => {
  if (!(await isRestoring()))
    throw httpError(409, "NOT_RESTORING", "No backup is being put back.");
};

export const retryRestore = async () => {
  await refuseUnlessRestoring();
  await retry();
};

export const stopRestore = async () => {
  await refuseUnlessRestoring();
  if (!(await cancel()))
    throw httpError(
      409,
      "RESTORE_TOO_FAR",
      "The restore is almost done and can't be stopped anymore.",
    );
};

export const lookForBackups = async () => {
  if ((await isRestoring()) || (await isInUse()))
    throw httpError(
      409,
      "SETUP_ALREADY_COMPLETED",
      "This Staaash is already in use.",
    );
  await requestBackupCheck();
};
