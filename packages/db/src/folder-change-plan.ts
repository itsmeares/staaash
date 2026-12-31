import type { Db } from "./client";
import { type FolderTreeChange, measureTree } from "./folder-tree-change";
import { resolveMutationStoragePath } from "./storage-mutation-executor";
import {
  type StorageMetadataOperation,
  type StorageMutationEntityInput,
  StorageMutationIntentError,
  StorageMutationRejectedError,
  type StorageMutationStepInput,
} from "./storage-mutations";

// Linux PATH_MAX is 4096 bytes including the terminating NUL.
const MAX_PATH_BYTES = 4_095;

/**
 * Renames, moves, trashes or restores a folder as one note: one rename on disk
 * and one row for the folder. Everything inside follows from `details.tree`.
 */
export const planFolderChange = async (
  client: Db,
  {
    filesRoot,
    folder,
    sourceKey,
    targetKey,
    data = {},
    to,
  }: {
    filesRoot: string;
    folder: {
      id: string;
      ownerUserId: string;
      name: string;
      parentId: string | null;
      deletedAt: Date | null;
      trashEntryId?: string | null;
      storageRevision?: number;
      locked?: boolean;
    };
    sourceKey: string;
    targetKey: string;
    data?: { name?: string; parentId?: string };
    /** The trash state after the change, when it changes. */
    to?: { deletedAt: string | null; trashEntryId: string | null };
  },
) => {
  const { id: folderId, ownerUserId, storageRevision = 0 } = folder;
  const from = { trashEntryId: folder.trashEntryId ?? null };
  const { items, longest, elsewhere } = await measureTree(
    client,
    folderId,
    sourceKey,
    from.trashEntryId,
  );
  if (elsewhere) {
    throw new StorageMutationIntentError(
      "A file in this folder is stored outside it.",
    );
  }
  const targetBytes = Buffer.byteLength(
    resolveMutationStoragePath(filesRoot, targetKey),
  );
  if (targetBytes + longest > MAX_PATH_BYTES)
    throw new StorageMutationRejectedError("STORAGE_PATH_TOO_LONG");
  const change = { ...data, ...to };
  const metadataOperations: StorageMetadataOperation[] = [
    {
      action: "update",
      entityType: "folder",
      entityId: folderId,
      preRevision: storageRevision,
      data: change,
    },
  ];
  if (from.trashEntryId && to && !to.trashEntryId) {
    metadataOperations.push({
      action: "delete_trash_entry",
      entityId: from.trashEntryId,
    });
  }
  const steps: StorageMutationStepInput[] =
    sourceKey === targetKey
      ? []
      : [
          {
            action: "rename",
            sourceKey,
            targetKey,
            expectedNodeType: "directory",
          },
        ];
  const entities: StorageMutationEntityInput[] = [
    {
      entityType: "folder",
      entityId: folderId,
      preRevision: storageRevision,
      postRevision: storageRevision + 1,
      beforeJson: {
        name: folder.name,
        parentId: folder.parentId,
        deletedAt: folder.deletedAt?.toISOString() ?? null,
        trashEntryId: from.trashEntryId,
      },
      afterJson: change,
    },
  ];
  const tree: FolderTreeChange = {
    ownerUserId,
    folderId,
    sourceKey,
    targetKey,
    itemCount: items,
    from,
    to: to ?? { ...from, deletedAt: null },
    ...(to?.trashEntryId
      ? {
          trashEntry: {
            id: to.trashEntryId,
            ownerUserId,
            rootKind: "folder",
            rootEntityId: folderId,
            deletedAt: to.deletedAt!,
            storageRootKey: targetKey,
            layoutVersion: "isolated",
            locked: folder.locked,
          },
        }
      : {}),
  };
  return {
    metadataOperations,
    steps,
    entities,
    details: { entityType: "folder", entityId: folderId, tree },
  };
};
