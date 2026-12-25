import { hashStorageMutationRequest } from "@staaash/db/storage-mutations";
import { z } from "zod";

import { getDb } from "@staaash/db/client";
import { readFolderSubtreeIds } from "@staaash/db/folder-tree";
import type { StorageMutationEntityInput } from "@staaash/db/storage-mutations";

import { prepareDurableStorageMutationParent } from "@/server/durable-storage-mutation";
import { FilesError } from "@/server/files/errors";
import { toBatchMoveOperationResponse } from "@/server/files/move-operation";

export const batchMoveRequestSchema = z.object({
  destinationFolderId: z.string().trim().min(1),
  items: z
    .array(
      z.object({
        id: z.string().trim().min(1),
        kind: z.enum(["file", "folder"]),
      }),
    )
    .min(1),
  source: z.enum(["direct", "paste"]).default("direct"),
});

type BatchMoveRequest = z.infer<typeof batchMoveRequestSchema>;

// Folder moves also guard every descendant so nested reads wait for completion.
// fallow-ignore-next-line complexity
const buildMoveGuardEntities = async (
  ownerUserId: string,
  request: BatchMoveRequest,
): Promise<StorageMutationEntityInput[]> => {
  const fileIds = request.items
    .filter((item) => item.kind === "file")
    .map((item) => item.id);
  const folderIds = request.items
    .filter((item) => item.kind === "folder")
    .map((item) => item.id);
  const subtree = folderIds.length
    ? await readFolderSubtreeIds(getDb(), ownerUserId, folderIds, {
        includeDeletedRoots: true,
      })
    : [];
  const guardedFolderIds = subtree.map(({ id }) => id);
  const db = getDb();
  const folders = await db
    .selectFrom("Folder")
    .select(["id", "storageRevision"])
    .where("ownerUserId", "=", ownerUserId)
    .where("id", "in", [...guardedFolderIds, request.destinationFolderId])
    .execute();
  const files = await db
    .selectFrom("File")
    .select(["id", "storageRevision"])
    .where("ownerUserId", "=", ownerUserId)
    .where((eb) =>
      eb.or([eb("id", "in", fileIds), eb("folderId", "in", guardedFolderIds)]),
    )
    .execute();
  const entities = new Map<string, StorageMutationEntityInput>();
  const add = (
    entityType: "file" | "folder",
    row: { id: string; storageRevision: number },
  ) => {
    entities.set(`${entityType}:${row.id}`, {
      entityType,
      entityId: row.id,
      preRevision: row.storageRevision,
      postRevision: row.storageRevision,
    });
  };
  for (const file of files) add("file", file);
  for (const folder of folders) add("folder", folder);
  return [...entities.values()];
};

/**
 * Locked items move only while Locked is open. A browser may move things into
 * Locked's top folder without the PIN, since hiding a file needs none; a key
 * or a device never reaches Locked.
 */
const assertLockedMoveAllowed = async (
  ownerUserId: string,
  request: BatchMoveRequest,
  { lockedOpen, browser }: { lockedOpen: boolean; browser: boolean },
) => {
  if (lockedOpen) return;
  const idsOf = (kind: "file" | "folder") =>
    request.items.filter((item) => item.kind === kind).map((item) => item.id);
  const db = getDb();
  const [destination, lockedFile, lockedFolder] = await Promise.all([
    db
      .selectFrom("Folder")
      .select(["locked", "isLockedRoot"])
      .where("id", "=", request.destinationFolderId)
      .where("ownerUserId", "=", ownerUserId)
      .executeTakeFirst(),
    db
      .selectFrom("File")
      .leftJoin("Folder", "Folder.id", "File.folderId")
      .leftJoin("TrashEntry", "TrashEntry.id", "File.trashEntryId")
      .select("File.id")
      .where("File.ownerUserId", "=", ownerUserId)
      .where("File.id", "in", idsOf("file"))
      .where((eb) =>
        eb.or([
          eb("Folder.locked", "=", true),
          eb("TrashEntry.locked", "=", true),
        ]),
      )
      .limit(1)
      .executeTakeFirst(),
    db
      .selectFrom("Folder")
      .select("id")
      .where("ownerUserId", "=", ownerUserId)
      .where("id", "in", idsOf("folder"))
      .where("locked", "=", true)
      .limit(1)
      .executeTakeFirst(),
  ]);
  if (lockedFile || lockedFolder) throw new FilesError("LOCKED");
  if (destination?.locked && !(destination.isLockedRoot && browser)) {
    throw new FilesError("LOCKED");
  }
};

/**
 * Records a batch move as one journal parent. The worker runs it, so the
 * caller polls the operation until it settles.
 */
export const startBatchMove = async ({
  ownerUserId,
  idempotencyKey,
  request,
  access,
}: {
  ownerUserId: string;
  idempotencyKey: string;
  request: BatchMoveRequest;
  access: { lockedOpen: boolean; browser: boolean };
}) => {
  await assertLockedMoveAllowed(ownerUserId, request, access);
  const parent = await prepareDurableStorageMutationParent(
    {
      kind: "batch_move",
      ownerUserId,
      idempotencyKey,
      requestHash: hashStorageMutationRequest(request),
      intentJson: {
        version: 1,
        destinationFolderId: request.destinationFolderId,
        items: request.items,
        source: request.source,
      },
      resourceKeys: [],
      entities: await buildMoveGuardEntities(ownerUserId, request),
      handOffToWorker: true,
    },
    { allowInProgress: true },
  );
  return {
    mutationId: parent.mutation.id,
    operation: toBatchMoveOperationResponse(parent.mutation),
  };
};
