import { open } from "node:fs/promises";

import { StorageMutationRejectedError } from "@staaash/db/storage-mutations";

import { getStoragePath } from "@/server/storage";
import { assertStorageEntityReadable } from "@/server/storage-read-guard";

import { isMissingStorageObject, markContentMissing } from "./content-missing";
import { filesRepository } from "./repository";
import type { StoredFile } from "./types";

const fileChanged = () =>
  new StorageMutationRejectedError("STORAGE_ITEM_CHANGED");

/**
 * Opens a file's bytes, or null when there are none; the file is marked
 * missing then. Paths are the names people gave, so after a rename another
 * file can sit at this one. A storage change writes the bytes before it raises
 * the revision. So after open(), no running change and the same revision mean
 * the handle holds the bytes of the revision the caller read.
 */
export const openStoredFile = async (
  file: Pick<StoredFile, "id" | "storageKey" | "storageRevision">,
) => {
  let handle;
  try {
    handle = await open(getStoragePath(file.storageKey), "r");
  } catch (error) {
    if (!isMissingStorageObject(error)) throw error;
    // A move can take the file away mid-read. That is not a missing file.
    if (!(await markContentMissing(file))) throw fileChanged();
    return null;
  }
  try {
    await assertStorageEntityReadable("file", file.id);
    const current = await filesRepository.findFileById(file.id);
    // Deleted for good means the path may already belong to another file.
    if (
      !current ||
      (current.storageRevision ?? 0) !== (file.storageRevision ?? 0)
    )
      throw fileChanged();
    return handle;
  } catch (error) {
    await handle.close().catch(() => {});
    throw error;
  }
};
