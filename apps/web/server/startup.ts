import { verifyCommittedStorageUsage } from "@staaash/db/reconciliation";
import { readRestore } from "@staaash/db/restores";
import { assertStorageFilesystemSupported } from "@staaash/db/storage-mutation-executor";

import { keepWindowsUnsafeNames } from "@/server/files/storage-layout";
import { forgetAuthSecret, getAuthSecret } from "@/server/settings";
import { getStorageRoot } from "@/server/storage";

/** The auth secret exists and quotas add up. */
const checkDrive = async () => {
  await getAuthSecret();
  await verifyCommittedStorageUsage();
  // Decided once, so the name rule never changes while the server runs. A
  // disk that can't be checked yet keeps the Windows rules; health reports it.
  const traits = await assertStorageFilesystemSupported(getStorageRoot()).catch(
    () => null,
  );
  keepWindowsUnsafeNames(traits?.windowsUnsafeNames ?? false);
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
  if (await readRestore()) return true;
  // The restored drive has its own secret and quotas.
  reopening ??= (async () => {
    const closing = closings;
    forgetAuthSecret();
    await checkDrive();
    if (closing === closings) isClosed = false;
  })().finally(() => {
    reopening = null;
  });
  await reopening;
  return isClosed;
};
