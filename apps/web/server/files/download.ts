import { open } from "node:fs/promises";

import { StorageMutationRejectedError } from "@staaash/db/storage-mutations";

import { canAccessPrivateNamespace, isLockedClosed } from "@/server/access";
import { createRangeResponseFromHandle } from "@/server/downloads/range-response";
import { markContentMissing } from "@/server/files/content-missing";
import { FilesError } from "@/server/files/errors";
import { filesRepository } from "@/server/files/repository";
import { keepLockedOutOfCache } from "@/server/files/viewer";
import { actorOf, type Session } from "@/server/http/core";
import { recordFileAccessBestEffort } from "@/server/retrieval/recent-tracking";
import { getStoragePath } from "@/server/storage";
import { assertStorageEntityReadable } from "@/server/storage-read-guard";

const isFileUnreadable = (error: unknown) => {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === "ENOENT" || code === "EACCES" || code === "EISDIR";
};

const isMissingStorageObject = (error: unknown) => {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === "ENOENT" || code === "EISDIR";
};

/** Streams one of the signed-in user's files as an attachment, with Range support. */
// Missing, ranged, and full downloads each answer differently.
// fallow-ignore-next-line complexity
export const downloadPrivateFile = async ({
  request,
  session,
  fileId,
}: {
  request: Request;
  session: Session;
  fileId: string;
}) => {
  const file = await filesRepository.findFileById(fileId, {
    includeMissing: true,
  });

  if (!file || file.deletedAt) {
    throw new FilesError("FILE_NOT_FOUND");
  }

  if (
    !canAccessPrivateNamespace({
      actorUserId: session.user.id,
      namespaceOwnerUserId: file.ownerUserId,
    })
  ) {
    throw new FilesError("FILE_NOT_FOUND");
  }
  if (isLockedClosed(actorOf(session), file)) throw new FilesError("LOCKED");
  if (file.storageStatus === "missing") {
    throw new FilesError("FILE_CONTENT_MISSING");
  }

  const storagePath = getStoragePath(file.storageKey);
  await assertStorageEntityReadable("file", file.id);

  // Open explicitly so the file is proven readable before recording recents.
  let fileHandle;

  try {
    fileHandle = await open(storagePath, "r");
  } catch (openError) {
    if (isMissingStorageObject(openError)) {
      // A move can take the file away mid-read. That is not a missing file.
      if (!(await markContentMissing(file)))
        throw new StorageMutationRejectedError("STORAGE_ITEM_CHANGED");
      throw new FilesError("FILE_CONTENT_MISSING");
    }

    if (isFileUnreadable(openError)) {
      throw new FilesError("FILE_NOT_FOUND");
    }
    throw openError;
  }

  const response = await createRangeResponseFromHandle(
    request,
    fileHandle,
    file.sizeBytes,
    file.mimeType || "application/octet-stream",
    file.name,
    file.contentChecksum,
  );
  if (!response) throw new FilesError("FILE_CONTENT_CHANGED");

  // File is readable — record recents best-effort before streaming.
  await recordFileAccessBestEffort({
    actorUserId: session.user.id,
    actorRole: session.user.role,
    fileId: file.id,
    action: "downloaded",
  });

  return keepLockedOutOfCache(file, response);
};
