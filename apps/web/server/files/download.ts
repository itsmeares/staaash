import { canAccessPrivateNamespace, isLockedClosed } from "@/server/access";
import { createRangeResponseFromHandle } from "@/server/downloads/range-response";
import { FilesError } from "@/server/files/errors";
import { openStoredFile } from "@/server/files/open-stored-file";
import { filesRepository } from "@/server/files/repository";
import { keepLockedOutOfCache } from "@/server/files/viewer";
import { actorOf, type Session } from "@/server/http/core";
import { recordFileAccessBestEffort } from "@/server/retrieval/recent-tracking";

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

  // Open explicitly so the file is proven readable before recording recents.
  const fileHandle = await openStoredFile(file).catch((error) => {
    if ((error as NodeJS.ErrnoException).code === "EACCES")
      throw new FilesError("FILE_NOT_FOUND");
    throw error;
  });
  if (!fileHandle) throw new FilesError("FILE_CONTENT_MISSING");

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
    fileId: file.id,
    action: "downloaded",
  });

  return keepLockedOutOfCache(file, response);
};
