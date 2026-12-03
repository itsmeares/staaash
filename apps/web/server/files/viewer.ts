import { canAccessPrivateNamespace, isLockedClosed } from "@/server/access";
import { prismaFilesRepository } from "@/server/files/repository";
import type { FilesActor, StoredFile } from "@/server/files/types";

import { FilesError } from "./errors";

export const getAccessiblePrivateFile = async ({
  actorRole,
  actorUserId,
  lockedOpen,
  fileId,
}: FilesActor & {
  fileId: string;
}): Promise<StoredFile> => {
  const file = await prismaFilesRepository.findFileById(fileId);

  if (!file || file.deletedAt) {
    throw new FilesError("FILE_NOT_FOUND");
  }

  if (
    !canAccessPrivateNamespace({
      actorRole,
      actorUserId,
      namespaceOwnerUserId: file.ownerUserId,
    })
  ) {
    throw new FilesError("FILE_NOT_FOUND");
  }
  if (isLockedClosed({ lockedOpen }, file)) throw new FilesError("LOCKED");

  return file;
};

/** A shared computer keeps no copy of a Locked file in its browser cache. */
export const keepLockedOutOfCache = (
  file: Pick<StoredFile, "locked">,
  response: Response,
) => {
  if (file.locked) response.headers.set("cache-control", "no-store");
  return response;
};
