import { assertStorageEntityReadable } from "@/server/storage-read-guard";

import { filesRepository } from "./repository";
import type { StoredFile } from "./types";

/**
 * Marks a file whose path has nothing on it. Returns false when the file
 * changed since it was read: a running change moves the bytes before it raises
 * the revision, so only no running change and the same revision mean the
 * content is really gone. The write checks the revision itself, so it cannot
 * undo a repair that finishes in between.
 */
export const markContentMissing = async (
  file: Pick<StoredFile, "id" | "storageRevision">,
  repo: Pick<
    typeof filesRepository,
    "markFileStorageMissing"
  > = filesRepository,
) => {
  await assertStorageEntityReadable("file", file.id);
  return repo.markFileStorageMissing(file.id, file.storageRevision ?? 0);
};
