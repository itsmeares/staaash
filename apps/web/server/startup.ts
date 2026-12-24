import { isFilesFolderThere } from "@staaash/db/files-folder";
import { verifyCommittedStorageUsage } from "@staaash/db/reconciliation";
import { readRestore } from "@staaash/db/restores";
import { assertStorageFilesystemSupported } from "@staaash/db/storage-mutation-executor";

import { keepWindowsUnsafeNames } from "@/server/files/storage-layout";
import { forgetAuthSecret, getAuthSecret } from "@/server/settings";
import { getStorageRoot } from "@/server/storage";

const LOOK_EVERY_MS = 5_000;

/** Its message is for a closed page, which anyone can open. */
export class FilesDiskMissingError extends Error {
  // The HTTP error handler reads code and status from any error that has them.
  // fallow-ignore-next-line unused-class-member
  readonly code = "FILES_DISK_MISSING";
  // fallow-ignore-next-line unused-class-member
  readonly status = 503;

  constructor() {
    super("Staaash can't find its files. Their disk may not be connected.");
    this.name = "FilesDiskMissingError";
  }
}

let wasMissing: boolean | null = null;

const lookForFiles = async () => {
  const isMissing = !(await isFilesFolderThere(getStorageRoot()));
  if (isMissing && !wasMissing)
    console.warn(
      "[storage] The files folder does not hold this Staaash's files, so the drive is closed. Connect the disk, then restart Staaash.",
      { folder: getStorageRoot() },
    );
  if (!isMissing && wasMissing !== false) {
    // Decided once, so the name rule never changes while the drive is open. A
    // disk that can't be checked yet keeps the Windows rules; health reports it.
    const traits = await assertStorageFilesystemSupported(
      getStorageRoot(),
    ).catch(() => null);
    keepWindowsUnsafeNames(traits?.windowsUnsafeNames ?? false);
  }
  wasMissing = isMissing;
  return isMissing;
};

let look = { at: -Infinity, isMissing: Promise.resolve(false) };

/** Whether the disk with the files is not there. Every request asks. */
export const areFilesMissing = () => {
  if (performance.now() - look.at >= LOOK_EVERY_MS) {
    const next = { at: performance.now(), isMissing: lookForFiles() };
    // A database that did not answer is asked again by the next request.
    next.isMissing.catch(() => {
      next.at = -Infinity;
    });
    look = next;
  }
  return look.isMissing;
};

/** The auth secret exists and quotas add up. */
const checkDrive = async () => {
  await getAuthSecret();
  await verifyCommittedStorageUsage();
  await areFilesMissing();
};

let isClosed = false;
/** Counts closings, so that opening after one does not open during the next. */
let closings = 0;
let reopening: Promise<void> | null = null;

/** Runs before the server listens. */
export const startup = async () => {
  isClosed = (await readRestore()) !== null;
  if (!isClosed) await checkDrive();
};

/** From the moment a restore is asked for, the tables can go at any time. */
export const closeForRestore = () => {
  isClosed = true;
  closings += 1;
};

/** Whether a backup is being put back. Costs nothing on a drive in use. */
export const isRestoring = async () => {
  if (!isClosed) return false;
  const closing = closings;
  if (await readRestore()) return true;
  // The restored drive has its own secret and quotas.
  reopening ??= (async () => {
    forgetAuthSecret();
    await checkDrive();
    if (closing === closings) isClosed = false;
  })().finally(() => {
    reopening = null;
  });
  await reopening;
  return isClosed;
};
