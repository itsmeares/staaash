import type {
  StorageMetadataOperation,
  StorageMutationEntityInput,
  StorageMutationStepInput,
} from "./storage-mutations";

type FileChange = {
  originalName?: string;
  folderId?: string | null;
  deletedAt?: string | null;
  trashEntryId?: string | null;
};

/** Renames, moves, trashes or restores one file. */
export const planFileChange = ({
  file,
  content,
  targetKey,
  data,
  trashEntry,
}: {
  file: {
    id: string;
    ownerUserId: string;
    originalName: string;
    folderId: string | null;
    storageKey: string;
    storageStatus?: string;
    contentChecksum?: string | null;
    deletedAt: Date | null;
    trashEntryId?: string | null;
    storageRevision?: number;
    locked?: boolean;
  };
  /** The bytes to move; null when the file has none. */
  content: { sizeBytes: bigint; checksum: string | null } | null;
  targetKey: string;
  data: FileChange;
  /** The new trash entry, when the file goes to the trash. */
  trashEntry?: { id: string; deletedAt: Date };
}) => {
  const preRevision = file.storageRevision ?? 0;
  const change = {
    ...data,
    storageKey: targetKey,
    // Old files have no checksum yet; it was just read to move them.
    ...(!file.contentChecksum &&
    content?.checksum &&
    file.storageStatus !== "missing"
      ? { contentChecksum: content.checksum }
      : {}),
  };
  const metadataOperations: StorageMetadataOperation[] = [];
  if (trashEntry) {
    metadataOperations.push({
      action: "create_trash_entry",
      data: {
        id: trashEntry.id,
        ownerUserId: file.ownerUserId,
        rootKind: "file",
        rootEntityId: file.id,
        deletedAt: trashEntry.deletedAt.toISOString(),
        storageRootKey: targetKey,
        layoutVersion: "isolated",
        locked: file.locked,
      },
    });
  }
  metadataOperations.push({
    action: "update",
    entityType: "file",
    entityId: file.id,
    preRevision,
    data: change,
  });
  if (file.trashEntryId && data.trashEntryId === null) {
    metadataOperations.push({
      action: "delete_trash_entry",
      entityId: file.trashEntryId,
    });
  }
  const steps: StorageMutationStepInput[] =
    !content || file.storageKey === targetKey
      ? []
      : [
          {
            action: "rename",
            sourceKey: file.storageKey,
            targetKey,
            expectedNodeType: "file",
            expectedSizeBytes: content.sizeBytes,
            expectedChecksum: content.checksum,
          },
        ];
  const entities: StorageMutationEntityInput[] = [
    {
      entityType: "file",
      entityId: file.id,
      preRevision,
      postRevision: preRevision + 1,
      beforeJson: {
        storageKey: file.storageKey,
        name: file.originalName,
        folderId: file.folderId,
        deletedAt: file.deletedAt?.toISOString() ?? null,
        trashEntryId: file.trashEntryId ?? null,
      },
      afterJson: change,
    },
  ];
  return {
    metadataOperations,
    steps,
    entities,
    details: { entityType: "file", entityId: file.id },
  };
};
