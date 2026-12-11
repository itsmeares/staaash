import { verifyCommittedStorageUsage } from "@staaash/db/reconciliation";
import { assertStorageFilesystemSupported } from "@staaash/db/storage-mutation-executor";

import { keepWindowsUnsafeNames } from "@/server/files/storage-layout";
import { getAuthSecret } from "@/server/settings";
import { getStorageRoot } from "@/server/storage";

/** Runs before the server listens: the auth secret exists and quotas add up. */
export const startup = async () => {
  await getAuthSecret();
  await verifyCommittedStorageUsage();
  // Decided once, so the name rule never changes while the server runs. A
  // disk that can't be checked yet keeps the Windows rules; health reports it.
  const traits = await assertStorageFilesystemSupported(getStorageRoot()).catch(
    () => null,
  );
  keepWindowsUnsafeNames(traits?.windowsUnsafeNames ?? false);
};
