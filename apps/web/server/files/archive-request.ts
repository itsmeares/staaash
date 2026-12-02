import {
  getStorageMutationStateMap,
  StorageEntityUnavailableError,
} from "@/server/storage-read-guard";
import { readArchiveSelection } from "@staaash/db/archive-selection";
import { findOrCreateZipArchive } from "@staaash/db/zip-archives";

import { canAccessPrivateNamespace, isLockedClosed } from "@/server/access";
import { FilesError } from "@/server/files/errors";
import { getReadableArchiveStatus } from "@/server/files/archive-status";
import { findArchiveSelectionItems } from "@/server/files/repository";
import type { FilesActor } from "@/server/files/types";
import { getSystemSettings } from "@/server/settings";

const ZIP_ARCHIVE_RETENTION_DEFAULT_DAYS = 7;

/** Nothing in the zip is mid-move, so a move into Locked can't slip past. */
const assertSelectionSettled = async (
  files: { id: string }[],
  folders: { id: string }[],
) => {
  const [fileStates, folderStates] = await Promise.all([
    getStorageMutationStateMap(
      "file",
      files.map((file) => file.id),
    ),
    getStorageMutationStateMap(
      "folder",
      folders.map((folder) => folder.id),
    ),
  ]);
  const blocked =
    fileStates.values().next().value ?? folderStates.values().next().value;
  if (blocked) throw new StorageEntityUnavailableError(blocked);
};

/**
 * A ready zip still matches its files when it downloads. One made before a
 * file moved into Locked, changed, or went to trash stays behind.
 */
export const assertArchiveCurrent = async (
  archive: { userId: string; contentKey: string; idsJson: unknown },
  locked: boolean,
) => {
  const { fileIds = [], folderIds = [] } = archive.idsJson as {
    fileIds?: string[];
    folderIds?: string[];
  };
  const current = await readArchiveSelection(
    archive.userId,
    fileIds,
    folderIds,
    locked,
  );
  if (current.contentKey !== archive.contentKey) {
    throw new FilesError("FILE_NOT_FOUND");
  }
  await assertSelectionSettled(current.filesToZip, current.allFolders);
};

// fallow-ignore-next-line complexity
export const requestArchive = async (actor: FilesActor, ids: string[]) => {
  const fileIds: string[] = [];
  const folderIds: string[] = [];
  let sourceSizeBytes = 0n;

  // Someone else's item reads as missing before any Locked check can say more.
  const owns = (item: { ownerUserId: string }) =>
    canAccessPrivateNamespace({
      actorRole: actor.actorRole,
      actorUserId: actor.actorUserId,
      namespaceOwnerUserId: item.ownerUserId,
    });
  const found = await findArchiveSelectionItems(ids);
  const files = found.files.filter(owns);
  const folders = found.folders.filter(owns);
  const filesById = new Map(files.map((file) => [file.id, file]));
  const foldersById = new Map(folders.map((folder) => [folder.id, folder]));
  // One zip is all Locked or all outside it.
  const selected = [...files, ...folders];
  const locked = selected.some((item) => item.locked);
  if (selected.some((item) => item.locked !== locked)) {
    throw new FilesError("LOCKED_NOT_ALLOWED");
  }
  if (folders.some((folder) => folder.isLockedRoot)) {
    throw new FilesError("LOCKED_ROOT_IMMUTABLE");
  }
  if (isLockedClosed(actor, { locked })) throw new FilesError("LOCKED");

  for (const id of ids) {
    const file = filesById.get(id);
    const folder = foldersById.get(id);

    if (file && !file.deletedAt) {
      fileIds.push(id);
      sourceSizeBytes += file.sizeBytes;
    } else if (folder && !folder.deletedAt) {
      folderIds.push(id);
    } else {
      throw new FilesError("FILE_NOT_FOUND");
    }
  }

  const settings = await getSystemSettings();
  const retentionDays =
    settings.zipArchiveRetentionDays ?? ZIP_ARCHIVE_RETENTION_DEFAULT_DAYS;
  const expiresAt = new Date(Date.now() + retentionDays * 24 * 60 * 60 * 1000);

  const { contentKey, filesToZip, allFolders } = await readArchiveSelection(
    actor.actorUserId,
    fileIds,
    folderIds,
    locked,
  );
  await assertSelectionSettled(filesToZip, allFolders);
  const { archive } = await findOrCreateZipArchive({
    userId: actor.actorUserId,
    contentKey,
    idsJson: { fileIds, folderIds, ...(locked ? { locked } : {}) },
    expiresAt,
    sourceSizeBytes,
  });

  return {
    archiveId: archive.id,
    status: await getReadableArchiveStatus(archive),
  };
};
