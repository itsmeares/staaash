import { assertStorageEntityReadable } from "@/server/storage-read-guard";

import { filesRepository } from "./repository";
import type { StoredFile } from "./types";

/**
 * Marks a file whose path has nothing on it. Returns false when the file
 * changed since it was read: a running change moves the bytes before it raises
 * the revision, so only no running change and the same revision mean the
 * content is really gone.
 */
export const markContentMissing = async (
  file: Pick<StoredFile, "id" | "storageRevision">,
  repo: Pick<
    typeof filesRepository,
    "findFileById" | "markFileStorageMissing"
  > = filesRepository,
) => {
  await assertStorageEntityReadable("file", file.id);
  const current = await repo.findFileById(file.id, { includeMissing: true });
  if (
    !current ||
    (current.storageRevision ?? 0) !== (file.storageRevision ?? 0)
  )
    return false;
  await repo.markFileStorageMissing(file.id);
  return true;
};
