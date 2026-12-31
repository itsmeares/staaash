import { sql, type Sql } from "@staaash/db/client";
import { activeFolderTrees } from "@staaash/db/folder-tree-change";
import {
  findBlockingStorageMutationForEntity,
  findBlockingStorageMutationForThumbnail,
  listBlockingStorageMutationsForEntities,
} from "@staaash/db/storage-mutations";

export type StorageMutationState = {
  id: string;
  kind: string;
  status: string;
};

export const storageReadPredicate = (userId: string, id: Sql, kind: Sql) => sql`
  NOT EXISTS (
    SELECT 1 FROM "StorageMutationEntity" entity JOIN "StorageMutation" mutation ON mutation.id = entity."mutationId"
    WHERE entity."entityId" = ${id} AND entity."entityType" = ${kind}
      AND mutation.status IN ('prepared', 'running', 'retrying', 'metadata_committed', 'finalizing', 'recovery_required')
  ) AND NOT EXISTS (
    SELECT 1 FROM "StorageMutation" mutation WHERE mutation.kind = 'legacy_recovery' AND mutation.status = 'recovery_required'
      AND (mutation."ownerUserId" = ${userId} OR EXISTS (
        SELECT 1 FROM "StorageMutationResource" resource WHERE resource."mutationId" = mutation.id
          AND resource."resourceKey" = 'storage:global-recovery' AND resource."releasedAt" IS NULL
      ))
  ) AND ${id} NOT IN (
    WITH RECURSIVE inside AS (
      SELECT active."folderId" AS id FROM (${activeFolderTrees}) active WHERE active."ownerUserId" = ${userId}
      UNION
      SELECT child.id FROM "Folder" child JOIN inside ON child."parentId" = inside.id
    )
    SELECT id FROM inside
    UNION ALL
    SELECT file.id FROM "File" file JOIN inside ON inside.id = file."folderId"
  )`;

type StorageMutationEntityType =
  | "file"
  | "folder"
  | "derivative"
  | "archive"
  | "upload_session"
  | "trash_entry"
  | "version";

export class StorageEntityUnavailableError extends Error {
  readonly code: "STORAGE_MUTATION_RECOVERING" | "STORAGE_RECOVERY_REQUIRED";
  readonly status = 503;
  readonly mutationId: string;
  /** Sent with the error, so a client can tell which change holds the item. */
  readonly details: { mutationKind: string };

  constructor(state: StorageMutationState) {
    const stopped = state.status === "recovery_required";
    super(
      stopped
        ? "The drive's owner has to review a storage change in Admin before this can be opened."
        : "Storage operation is being recovered.",
    );
    this.name = "StorageEntityUnavailableError";
    this.code = stopped
      ? "STORAGE_RECOVERY_REQUIRED"
      : "STORAGE_MUTATION_RECOVERING";
    this.mutationId = state.id;
    this.details = { mutationKind: state.kind };
  }
}

export const createStorageEntityUnavailableResponse = (
  error: StorageEntityUnavailableError,
) =>
  Response.json(
    { error: error.message, code: error.code },
    {
      status: error.status,
      headers: { "X-Storage-Mutation-Id": error.mutationId },
    },
  );

export const assertStorageEntityReadable = async (
  entityType: StorageMutationEntityType,
  entityId: string,
) => {
  const row = await findBlockingStorageMutationForEntity({
    entityType,
    entityId,
  });
  if (row) throw new StorageEntityUnavailableError(row.mutation);
};

export const assertThumbnailReadable = async (
  item: Parameters<typeof findBlockingStorageMutationForThumbnail>[0],
) => {
  const state = await findBlockingStorageMutationForThumbnail(item);
  if (state) throw new StorageEntityUnavailableError(state);
};

export const getStorageMutationStateMap = async (
  entityType: StorageMutationEntityType,
  entityIds: string[],
) => {
  const direct = await listBlockingStorageMutationsForEntities({
    entityType,
    entityIds,
  });
  return new Map(direct.map((row) => [row.entityId, row.mutation]));
};
