import { randomUUID } from "node:crypto";

import { getDb } from "@staaash/db/client";
import {
  assertStorageKeysUnused,
  claimStorageMutation,
  completeStorageMutationParent,
} from "@staaash/db/storage-mutations";

import {
  findDurableStorageMutationReplay,
  hashDurableStorageRequest,
  prepareDurableStorageMutationParent,
} from "@/server/durable-storage-mutation";
import { isLockedClosed } from "@/server/access";
import { FilesError } from "@/server/files/errors";
import { operationStatus } from "@/server/files/move-operation";
import { filesService } from "@/server/files/service";
import type {
  ClearTrashOperationResponse,
  TrashClearResult,
} from "@/server/files/types";

type ClearTrashInput = Parameters<typeof filesService.clearTrash>[0];
type ClearTrashActor = Pick<
  ClearTrashInput,
  "actorUserId" | "actorRole" | "lockedOpen"
>;
type ClearTrashOrderedItems = NonNullable<
  ClearTrashInput["storageMutationOrderedItems"]
>;
type ClearTrashPriorChildren = NonNullable<
  ClearTrashInput["storageMutationPriorChildren"]
>;
type PreparedClearTrash = Awaited<
  ReturnType<typeof prepareDurableStorageMutationParent>
>;

// Locked's trash empties on its own, so a replay never mixes the two.
const clearTrashRequestHash = (locked: boolean) =>
  hashDurableStorageRequest(
    locked ? { action: "clear_trash", locked } : { action: "clear_trash" },
  );

// Checked before any replay, so a closed Locked never learns of a running one.
const assertLockedTrashOpen = (actor: ClearTrashActor, locked: boolean) => {
  if (isLockedClosed(actor, { locked })) throw new FilesError("LOCKED");
};

// Trash from before 1.0 has no folder of its own and cannot be purged. It
// stays, so it cannot stop the rest of the trash from being emptied.
const readClearTrashItems = async (
  actor: ClearTrashActor,
  locked: boolean,
): Promise<ClearTrashOrderedItems> => {
  const listing = await filesService.listTrashFolders({ ...actor, locked });
  const old = await getDb()
    .selectFrom("TrashEntry")
    .select("rootEntityId")
    .where("ownerUserId", "=", actor.actorUserId)
    .where("rootKind", "=", "folder")
    .where("layoutVersion", "=", "legacy")
    .execute();
  const oldIds = new Set(old.map((entry) => entry.rootEntityId));
  return [
    ...listing.files.map((item) => ({
      kind: "file" as const,
      id: item.file.id,
      deletedAt: item.file.deletedAt!.toISOString(),
      storageRevision: item.file.storageRevision ?? 0,
      trashEntryId: item.file.trashEntryId ?? null,
    })),
    ...listing.items
      .filter((item) => !oldIds.has(item.folder.id))
      .map((item) => ({
        kind: "folder" as const,
        id: item.folder.id,
        deletedAt: item.folder.deletedAt!.toISOString(),
        storageRevision: item.folder.storageRevision ?? 0,
        trashEntryId: item.folder.trashEntryId ?? null,
      })),
  ];
};

const readClearTrashPriorChildren = (
  resultJson: unknown,
): ClearTrashPriorChildren => {
  if (
    !resultJson ||
    typeof resultJson !== "object" ||
    !Array.isArray((resultJson as { children?: unknown }).children)
  ) {
    return [];
  }
  return (resultJson as { children: ClearTrashPriorChildren }).children;
};

const prepareClearTrash = async ({
  actor,
  idempotencyKey,
  orderedItems,
  locked,
}: {
  actor: ClearTrashActor;
  idempotencyKey: string;
  orderedItems: ClearTrashOrderedItems;
  locked: boolean;
}) =>
  prepareDurableStorageMutationParent({
    kind: "clear_trash",
    ownerUserId: actor.actorUserId,
    idempotencyKey,
    requestHash: clearTrashRequestHash(locked),
    intentJson: { version: 1, orderedItems },
  });

class ClearTrashRecoveringError extends Error {
  readonly status = 503;
  readonly code = "STORAGE_MUTATION_RECOVERING";
  readonly details = { mutationKind: "clear_trash" };
  constructor(readonly mutationId: string) {
    super("Clear trash is in progress or being recovered.");
  }
}

const executePreparedClearTrash = async ({
  parent,
  actor,
  idempotencyKey,
  orderedItems,
  locked,
}: {
  parent: PreparedClearTrash;
  actor: ClearTrashActor;
  idempotencyKey: string;
  orderedItems: ClearTrashOrderedItems;
  locked: boolean;
}) => {
  if (parent.mutation.status === "succeeded") {
    return {
      mutationId: parent.mutation.id,
      result: parent.mutation.resultJson as Awaited<
        ReturnType<typeof filesService.clearTrash>
      >,
    };
  }
  const storedIntent = parent.mutation.intentJson as {
    orderedItems?: ClearTrashOrderedItems;
  };
  const leaseOwner = `web-clear-trash:${randomUUID()}`;
  const claimedParent = await claimStorageMutation({
    id: parent.mutation.id,
    leaseOwner,
  });
  if (!claimedParent) throw new ClearTrashRecoveringError(parent.mutation.id);
  const result = await filesService.clearTrash({
    ...actor,
    idempotencyKey,
    storageMutationParentId: claimedParent.id,
    storageMutationParentLeaseOwner: leaseOwner,
    storageMutationParentLeaseToken: claimedParent.leaseToken,
    storageMutationOrderedItems: storedIntent.orderedItems ?? orderedItems,
    storageMutationPriorChildren: readClearTrashPriorChildren(
      parent.mutation.resultJson,
    ),
    locked,
  });
  await completeStorageMutationParent({
    parentId: claimedParent.id,
    leaseOwner,
    leaseToken: claimedParent.leaseToken,
    resultJson: result,
  });
  return { mutationId: claimedParent.id, result };
};

/**
 * Empties the trash as one journal parent. A retry with the same key replays
 * the stored result or resumes the unfinished parent.
 */
export const clearTrash = async (
  actor: ClearTrashActor,
  idempotencyKey: string,
  { locked = false }: { locked?: boolean } = {},
) => {
  assertLockedTrashOpen(actor, locked);
  const replay = await findDurableStorageMutationReplay({
    kind: "clear_trash",
    ownerUserId: actor.actorUserId,
    idempotencyKey,
    requestHash: clearTrashRequestHash(locked),
  });
  if (replay) {
    return executePreparedClearTrash({
      parent: { mutation: replay, replayed: true },
      actor,
      idempotencyKey,
      orderedItems: [],
      locked,
    });
  }
  const orderedItems = await readClearTrashItems(actor, locked);
  const parent = await prepareClearTrash({
    actor,
    idempotencyKey,
    orderedItems,
    locked,
  });
  return executePreparedClearTrash({
    parent,
    actor,
    idempotencyKey,
    orderedItems,
    locked,
  });
};

const isTrashClearResult = (value: unknown): value is TrashClearResult =>
  Boolean(
    value &&
    typeof value === "object" &&
    typeof (value as TrashClearResult).deletedFolderCount === "number" &&
    typeof (value as TrashClearResult).deletedFileCount === "number",
  );

export const toClearTrashOperationResponse = (mutation: {
  id: string;
  status: string;
  intentJson: unknown;
  resultJson: unknown;
}): ClearTrashOperationResponse => {
  const status = operationStatus(mutation.status);
  const doneCount = readClearTrashPriorChildren(mutation.resultJson).length;
  // Completion redacts the intent, so a finished run counts its children.
  const intent = mutation.intentJson as { orderedItems?: unknown } | null;
  const progress = {
    operationId: mutation.id,
    totalCount: Array.isArray(intent?.orderedItems)
      ? intent.orderedItems.length
      : doneCount,
    doneCount,
  };
  if (status === "succeeded") {
    // Results older than a week are pruned; the run still finished.
    const result = mutation.resultJson;
    return {
      ...progress,
      status,
      ...(isTrashClearResult(result)
        ? {
            response: {
              deletedFolderCount: result.deletedFolderCount,
              deletedFileCount: result.deletedFileCount,
            },
          }
        : {}),
    };
  }
  if (status === "recovery_required") {
    return {
      ...progress,
      status,
      error: "Empty trash could not finish. Check the trash.",
    };
  }
  return { ...progress, status };
};

const findUnfinishedClearTrash = (ownerUserId: string, requestHash: string) =>
  getDb()
    .selectFrom("StorageMutation")
    .selectAll()
    .where("ownerUserId", "=", ownerUserId)
    .where("kind", "=", "clear_trash")
    .where("requestHash", "=", requestHash)
    .where("parentId", "is", null)
    .where("status", "in", ["prepared", "running", "retrying"])
    .orderBy("createdAt", "desc")
    .limit(1)
    .executeTakeFirst();

/**
 * Records Empty trash as one journal parent for the worker to run, so the
 * caller polls the operation. A second request while one runs follows that
 * run instead of queueing behind its locks.
 */
export const startClearTrash = async (
  actor: ClearTrashActor,
  idempotencyKey: string,
  { locked = false }: { locked?: boolean } = {},
) => {
  assertLockedTrashOpen(actor, locked);
  const requestHash = clearTrashRequestHash(locked);
  const replay = await findDurableStorageMutationReplay(
    {
      kind: "clear_trash",
      ownerUserId: actor.actorUserId,
      idempotencyKey,
      requestHash,
    },
    { allowInProgress: true },
  );
  // A late repeat must not follow a newer run that is not its own.
  if (!replay) await assertStorageKeysUnused([idempotencyKey]);
  const existing =
    replay ?? (await findUnfinishedClearTrash(actor.actorUserId, requestHash));
  if (existing) return toClearTrashOperationResponse(existing);
  const parent = await prepareDurableStorageMutationParent(
    {
      kind: "clear_trash",
      ownerUserId: actor.actorUserId,
      idempotencyKey,
      requestHash,
      intentJson: {
        version: 1,
        orderedItems: await readClearTrashItems(actor, locked),
      },
      handOffToWorker: true,
    },
    { allowInProgress: true },
  );
  return toClearTrashOperationResponse(parent.mutation);
};
