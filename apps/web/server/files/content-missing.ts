import { isFilesFolderThere } from "@staaash/db/files-folder";

import { FilesDiskMissingError } from "@/server/startup";
import { getStorageRoot } from "@/server/storage";
import { assertStorageEntityReadable } from "@/server/storage-read-guard";

import { filesRepository } from "./repository";
import type { StoredFile } from "./types";

/** Nothing at the path, or a folder where the file should be. */
export const isMissingStorageObject = (error: unknown) => {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === "ENOENT" || code === "EISDIR";
};

/** A download goes on without this, and the next one finds the damage again. */
export const markContentDamaged = (
  file: Pick<StoredFile, "id" | "storageRevision">,
  damaged = true,
) =>
  filesRepository
    .markFileStorageDamaged(file.id, file.storageRevision ?? 0, damaged)
    .catch((error: unknown) => {
      console.warn("[files] Could not save whether a file is damaged.", error);
    });

/**
 * Marks a file whose path has nothing on it. Returns false when the file
 * changed since it was read: a running change moves the bytes before it raises
 * the revision, so only no running change and the same revision mean the
 * content is really gone. The write checks the revision itself, so it cannot
 * undo a repair that finishes in between. When the whole disk is gone, no file
 * is marked.
 */
export const markContentMissing = async (
  file: Pick<StoredFile, "id" | "storageRevision">,
) => {
  await assertStorageEntityReadable("file", file.id);
  if (!(await isFilesFolderThere(getStorageRoot())))
    throw new FilesDiskMissingError();
  return filesRepository.markFileStorageMissing(
    file.id,
    file.storageRevision ?? 0,
  );
};
