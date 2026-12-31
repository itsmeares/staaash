import { hashStorageMutationRequest } from "@staaash/db/storage-mutations";
import { z } from "zod";

import { getDb, sql } from "@staaash/db/client";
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

/**
 * What is inside the selected folders and waits for the owner's review. It
 * keeps its place locked, so the move could never start.
 */
const findStoppedInside = async (ownerUserId: string, folderIds: string[]) =>
  (
    await sql<
      Pick<StorageMutationEntityInput, "entityType" | "entityId"> & {
        storageRevision: number;
      }
    >`
      WITH RECURSIVE up AS (
        SELECT entity."entityType", entity."entityId",
          COALESCE(file."storageRevision", folder."storageRevision") AS "storageRevision",
          COALESCE(file."folderId", folder."parentId") AS "folderId"
        FROM "StorageMutation" mutation
        JOIN "StorageMutationEntity" entity ON entity."mutationId" = mutation.id
        LEFT JOIN "File" file ON entity."entityType" = 'file' AND file.id = entity."entityId"
        LEFT JOIN "Folder" folder ON entity."entityType" = 'folder' AND folder.id = entity."entityId"
        WHERE mutation."ownerUserId" = ${ownerUserId} AND mutation.status = 'recovery_required'
      UNION
        SELECT up."entityType", up."entityId", up."storageRevision", parent."parentId"
        FROM up JOIN "Folder" parent ON parent.id = up."folderId"
      )
      SELECT "entityType", "entityId", "storageRevision" FROM up
      WHERE "folderId" = ANY(${folderIds}::text[])
      LIMIT 1`.execute(getDb())
  ).rows;

/**
 * Holds the selected items and the destination until the move is done. What is
 * inside a folder stays usable until that folder's own turn, which hides it.
 */
const buildMoveGuardEntities = async (
  ownerUserId: string,
  request: BatchMoveRequest,
): Promise<StorageMutationEntityInput[]> => {
  const idsOf = (kind: "file" | "folder") =>
    request.items.filter((item) => item.kind === kind).map((item) => item.id);
  const stopped = await findStoppedInside(ownerUserId, idsOf("folder"));
  const guarded = await Promise.all(
    (
      [
        ["file", "File", idsOf("file")],
        ["folder", "Folder", [...idsOf("folder"), request.destinationFolderId]],
      ] as const
    ).map(async ([entityType, table, ids]) =>
      (
        await getDb()
          .selectFrom(table as "File")
          .select(["id", "storageRevision"])
          .where("ownerUserId", "=", ownerUserId)
          .where("id", "in", ids)
          .execute()
      ).map((row) => ({ ...row, entityType, entityId: row.id })),
    ),
  );
  // Naming a stopped item makes the journal refuse the move and say why.
  return [...guarded.flat(), ...stopped].map(
    ({ entityType, entityId, storageRevision }) => ({
      entityType,
      entityId,
      preRevision: storageRevision,
      postRevision: storageRevision,
    }),
  );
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
