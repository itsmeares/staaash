// Parent mutation families intentionally share resumable child orchestration.
// fallow-ignore-file code-duplication
import path from "node:path";
import { lstat } from "node:fs/promises";

import { buildSafeRenamedFileName } from "@staaash/config/file-names";
import { type Db, getDb, type JsonValue } from "@staaash/db/client";
import { findStoredMediaDerivatives } from "@staaash/db/media-derivatives";
import {
  buildFileVersionPurge,
  findFileVersions,
} from "@staaash/db/file-versions";
import {
  readFolderAncestorIds,
  readFolderSubtreeIds,
} from "@staaash/db/folder-tree";
import {
  buildStorageMutationChildRequestHashPayload,
  completeStorageMutationParent,
  recordStorageMutationParentChild,
  renewStorageMutationLease,
  storagePathResourceKey,
  type ClaimedStorageMutation,
  type StorageMetadataOperation,
  type StorageMutationStepInput,
} from "@staaash/db/storage-mutations";
import {
  calculateStorageFileChecksum,
  captureTreeManifest,
  type CapturedTreeEntry,
  resolveMutationStoragePath,
  StorageMutationAmbiguityError,
} from "@staaash/db/storage-mutation-executor";

import type { WorkerStoragePaths } from "../storage-maintenance.js";
import {
  hashWorkerStorageRequest,
  runWorkerStorageMutation,
} from "../durable-storage-mutation.js";
import {
  assertTrashItemEligible,
  parseClearTrashIntent,
  parseTrashRetentionIntent,
  TrashItemIdentityChangedError,
  type TrashItemIdentity,
} from "./trash-retention-eligibility.js";

type ParentChild = {
  ordinal: number;
  childId: string | null;
  result: Record<string, unknown>;
};

const recordBatchMoveAccess = async (
  ownerUserId: string,
  item: { id: string; kind: "file" | "folder" },
) => {
  try {
    const interactedAt = new Date();
    if (item.kind === "folder") {
      const folder = await getDb()
        .selectFrom("Folder")
        .select(["isFilesRoot", "locked"])
        .where("id", "=", item.id)
        .executeTakeFirst();
      // Locked keeps no history.
      if (!folder || folder.isFilesRoot || folder.locked) return;
      await getDb()
        .insertInto("RecentFolder")
        .values({
          userId: ownerUserId,
          folderId: item.id,
          lastInteractedAt: interactedAt,
          lastAction: "moved",
        })
        .onConflict((conflict) =>
          conflict.columns(["userId", "folderId"]).doUpdateSet({
            lastInteractedAt: interactedAt,
            lastAction: "moved",
          }),
        )
        .execute();
      return;
    }
    const file = await getDb()
      .selectFrom("File")
      .leftJoin("Folder", "Folder.id", "File.folderId")
      .select("Folder.locked")
      .where("File.id", "=", item.id)
      .executeTakeFirst();
    if (!file || file.locked) return;
    await getDb()
      .insertInto("RecentFile")
      .values({
        userId: ownerUserId,
        fileId: item.id,
        lastInteractedAt: interactedAt,
        lastAction: "moved",
      })
      .onConflict((conflict) =>
        conflict.columns(["userId", "fileId"]).doUpdateSet({
          lastInteractedAt: interactedAt,
          lastAction: "moved",
        }),
      )
      .execute();
  } catch (error) {
    console.error("recent-tracking: failed to record file move", {
      targetKind: item.kind,
      targetId: item.id,
      ownerUserId,
      error,
    });
  }
};

type TrashPurgeItem = {
  id: string;
  kind: "file" | "folder";
  identity: TrashItemIdentity & { cutoff?: Date };
};

const assertRetentionEligibility = (
  parent: ClaimedStorageMutation,
  item: TrashPurgeItem,
  current: {
    ownerUserId: string;
    deletedAt: Date | null;
    storageRevision: number;
    trashEntryId: string | null;
  },
) => {
  assertTrashItemEligible({
    ownerUserId: parent.ownerUserId,
    expected: item.identity,
    current,
    cutoff: item.identity.cutoff,
  });
};

const checksumIfPresent = async (filesRoot: string, storageKey: string) => {
  const target = resolveMutationStoragePath(filesRoot, storageKey);
  try {
    const stats = await lstat(target);
    if (!stats.isFile()) {
      return undefined;
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  try {
    return await calculateStorageFileChecksum(filesRoot, storageKey);
  } catch (error) {
    if (error instanceof StorageMutationAmbiguityError) return undefined;
    throw error;
  }
};

export class ParentChildRecoveryRequiredError extends Error {
  readonly childMutationId: string;

  constructor(childMutationId: string) {
    super(
      `Child storage mutation ${childMutationId} requires operator recovery.`,
    );
    this.name = "ParentChildRecoveryRequiredError";
    this.childMutationId = childMutationId;
  }
}

const readChildren = (value: JsonValue | null): ParentChild[] =>
  value &&
  typeof value === "object" &&
  !Array.isArray(value) &&
  Array.isArray((value as { children?: unknown }).children)
    ? ((value as { children: ParentChild[] }).children ?? [])
    : [];

const renewParent = (parent: ClaimedStorageMutation, leaseOwner: string) =>
  renewStorageMutationLease({
    id: parent.id,
    leaseOwner,
    leaseToken: parent.leaseToken,
  });

const recordChild = async ({
  parent,
  leaseOwner,
  ordinal,
  childId,
  result,
}: {
  parent: ClaimedStorageMutation;
  leaseOwner: string;
  ordinal: number;
  childId: string | null;
  result: Record<string, unknown>;
}) =>
  recordStorageMutationParentChild({
    parentId: parent.id,
    leaseOwner,
    leaseToken: parent.leaseToken,
    ordinal,
    childId,
    result: result as JsonValue,
  });

const readFolderKeyResolver = async (
  ownerUserId: string,
  folderIds: string[],
  subtreeRootId?: string,
  db: Db = getDb(),
) => {
  const [ancestorIds, subtreeIds] = await Promise.all([
    readFolderAncestorIds(db, ownerUserId, folderIds),
    subtreeRootId ? readFolderSubtreeIds(db, ownerUserId, subtreeRootId) : [],
  ]);
  const [owner, folders] = await Promise.all([
    db
      .selectFrom("User")
      .select("storageId")
      .where("id", "=", ownerUserId)
      .executeTakeFirstOrThrow(),
    db
      .selectFrom("Folder")
      .select([
        "id",
        "parentId",
        "name",
        "isFilesRoot",
        "isLockedRoot",
        "deletedAt",
        "storageRevision",
      ])
      .where("ownerUserId", "=", ownerUserId)
      .where("id", "in", [
        ...new Set([...ancestorIds, ...subtreeIds].map(({ id }) => id)),
      ])
      .execute(),
  ]);
  const folderMap = new Map(folders.map((folder) => [folder.id, folder]));
  const resolve = (folderId: string) => {
    const names: string[] = [];
    let current = folderMap.get(folderId);
    const seen = new Set<string>();
    while (current && !current.isFilesRoot) {
      if (seen.has(current.id)) throw new Error("FOLDER_MOVE_CYCLE");
      seen.add(current.id);
      names.unshift(current.name);
      current = current.parentId ? folderMap.get(current.parentId) : undefined;
    }
    if (!current?.isFilesRoot) throw new Error("FOLDER_PARENT_MISSING");
    return path.posix.join("files", owner.storageId, ...names);
  };
  return { folderMap, resolve, subtreeIds };
};

const buildFolderKeyResolver = async (
  ownerUserId: string,
  destinationId: string,
  subtreeRootId?: string,
) => {
  const { folderMap, resolve, subtreeIds } = await readFolderKeyResolver(
    ownerUserId,
    [destinationId, ...(subtreeRootId ? [subtreeRootId] : [])],
    subtreeRootId,
  );
  const descendantIds = new Set(
    subtreeIds.map(({ id }) => id).filter((id) => id !== subtreeRootId),
  );
  if (descendantIds.has(destinationId)) throw new Error("FOLDER_MOVE_CYCLE");
  return { descendantIds, folderMap, resolve };
};

const readBatchMoveIntent = (intentJson: unknown) => {
  const intent = intentJson as {
    destinationFolderId?: unknown;
    items?: unknown;
  };
  if (
    typeof intent.destinationFolderId !== "string" ||
    !Array.isArray(intent.items)
  ) {
    return null;
  }
  return {
    destinationFolderId: intent.destinationFolderId,
    items: intent.items as Array<{ id?: unknown; kind?: unknown }>,
  };
};

const batchMovePaths = async (
  ownerUserId: string,
  intent: NonNullable<ReturnType<typeof readBatchMoveIntent>>,
  client: Db,
) => {
  const idsOf = (kind: string) =>
    intent.items
      .filter((item) => item.kind === kind && typeof item.id === "string")
      .map((item) => item.id as string);
  const fileIds = idsOf("file");
  const [{ folderMap, resolve }, files] = await Promise.all([
    readFolderKeyResolver(
      ownerUserId,
      [intent.destinationFolderId, ...idsOf("folder")],
      undefined,
      client,
    ),
    client
      .selectFrom("File")
      .select(["id", "originalName", "storageKey"])
      .where("ownerUserId", "=", ownerUserId)
      .where("id", "in", fileIds)
      .execute(),
  ]);
  const destinationKey = resolve(intent.destinationFolderId);
  const fileById = new Map(files.map((file) => [file.id, file]));
  return intent.items.flatMap((item) => {
    const file = item.kind === "file" ? fileById.get(String(item.id)) : null;
    if (file) {
      return [
        file.storageKey,
        path.posix.join(destinationKey, file.originalName),
      ];
    }
    const folder =
      item.kind === "folder" ? folderMap.get(String(item.id)) : null;
    if (!folder) throw new Error("BATCH_MOVE_ITEM_NOT_FOUND");
    return [resolve(folder.id), path.posix.join(destinationKey, folder.name)];
  });
};

/**
 * A batch move locks the old and new path of each selected item. A path lock
 * covers everything below it, so the lock count follows the selection rather
 * than the number of files inside the moved folders.
 */
export const batchMoveClaimResourceKeys = async (
  mutation: { ownerUserId: string; intentJson: unknown },
  client: Db = getDb(),
) => {
  const intent = readBatchMoveIntent(mutation.intentJson);
  try {
    if (!intent) throw new Error("Invalid batch move intent.");
    const paths = await batchMovePaths(mutation.ownerUserId, intent, client);
    return paths.map((key) =>
      storagePathResourceKey(mutation.ownerUserId, key),
    );
  } catch {
    // An item that cannot be placed locks the whole account instead.
    return [`owner:${mutation.ownerUserId}`];
  }
};

const batchChildKey = (parent: ClaimedStorageMutation, ordinal: number) =>
  `${parent.idempotencyKey}:${ordinal}`;

// A restart replays every item, so existing children are read in one query
// instead of one lookup per item.
const readBatchChildren = async (
  parent: ClaimedStorageMutation,
  itemCount: number,
) => {
  const children = await getDb()
    .selectFrom("StorageMutation")
    .select([
      "id",
      "parentId",
      "kind",
      "ownerUserId",
      "requestHash",
      "status",
      "idempotencyKey",
      "completedAt",
    ])
    .where(
      "idempotencyKey",
      "in",
      Array.from({ length: itemCount }, (_, ordinal) =>
        batchChildKey(parent, ordinal),
      ),
    )
    .execute();
  // Children run one at a time, so only the last one to finish can have
  // crashed before its Recent entry was written.
  const latest = children.reduce<(typeof children)[number] | undefined>(
    (last, child) =>
      child.completedAt &&
      (!last?.completedAt || child.completedAt > last.completedAt)
        ? child
        : last,
    undefined,
  );
  return {
    byKey: new Map(children.map((child) => [child.idempotencyKey, child])),
    latestId: latest?.id,
  };
};

type BatchChildren = Awaited<ReturnType<typeof readBatchChildren>>;
type BatchChild = NonNullable<ReturnType<BatchChildren["byKey"]["get"]>>;

const resolveExistingBatchChild = ({
  parent,
  existing,
  expectedKind,
  requestHashPayload,
  item,
}: {
  parent: ClaimedStorageMutation;
  existing: BatchChild;
  expectedKind: "file_move" | "folder_move";
  requestHashPayload: unknown;
  item: { id: string; kind: "file" | "folder" };
}) => {
  const identityMatches = [
    existing.parentId === parent.id,
    existing.kind === expectedKind,
    existing.ownerUserId === parent.ownerUserId,
    existing.requestHash === hashWorkerStorageRequest(requestHashPayload),
  ].every(Boolean);
  if (!identityMatches) {
    throw new Error("Batch child idempotency identity mismatch.");
  }
  if (existing.status === "succeeded") {
    return { childId: existing.id, result: { ...item, status: "moved" } };
  }
  if (existing.status === "recovery_required") {
    throw new ParentChildRecoveryRequiredError(existing.id);
  }
  throw new Error("Child storage mutation is still recovering.");
};

const requireBatchDestination = async (
  destinationFolderId: string,
  ownerUserId: string,
) => {
  const destination = await getDb()
    .selectFrom("Folder")
    .select([
      "id",
      "ownerUserId",
      "deletedAt",
      "storageRevision",
      "isLockedRoot",
    ])
    .where("id", "=", destinationFolderId)
    .executeTakeFirst();
  if (
    [
      !destination,
      destination?.ownerUserId !== ownerUserId,
      destination?.deletedAt,
    ].some(Boolean)
  ) {
    throw new Error("DESTINATION_FOLDER_NOT_FOUND");
  }
  return destination!;
};

const requireActiveBatchFile = <
  T extends {
    ownerUserId: string;
    deletedAt: Date | null;
  },
>(
  file: T | undefined,
  ownerUserId: string,
): T => {
  if (
    [!file, file?.ownerUserId !== ownerUserId, file?.deletedAt].some(Boolean)
  ) {
    throw new Error("FILE_NOT_FOUND");
  }
  return file!;
};

const resolveBatchFileChecksum = async (
  filesRoot: string,
  file: { contentChecksum: string | null; storageKey: string },
) =>
  file.contentChecksum ?? (await checksumIfPresent(filesRoot, file.storageKey));

/**
 * What a file marked missing still has at its path: null for nothing, or
 * damaged bytes its record does not describe. Any other file is as recorded.
 */
const readBatchFileContent = async (
  filesRoot: string,
  file: {
    storageStatus: string;
    contentChecksum: string | null;
    sizeBytes: bigint;
    storageKey: string;
  },
) => {
  if (file.storageStatus !== "missing") {
    return {
      sizeBytes: file.sizeBytes,
      checksum: await resolveBatchFileChecksum(filesRoot, file),
    };
  }
  try {
    const { size } = await lstat(
      resolveMutationStoragePath(filesRoot, file.storageKey),
    );
    return {
      sizeBytes: BigInt(size),
      checksum: await checksumIfPresent(filesRoot, file.storageKey),
    };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
};

/**
 * Moving into Locked never asks about a name that is taken; it picks
 * "name (1)" instead, as an upload does.
 */
const freeLockedName = async (
  ownerUserId: string,
  destinationId: string,
  name: string,
  { keepExtension }: { keepExtension: boolean },
) => {
  const db = getDb();
  const [files, folders] = await Promise.all([
    db
      .selectFrom("File")
      .select("originalName")
      .where("ownerUserId", "=", ownerUserId)
      .where("folderId", "=", destinationId)
      .where("deletedAt", "is", null)
      .execute(),
    db
      .selectFrom("Folder")
      .select("name")
      .where("ownerUserId", "=", ownerUserId)
      .where("parentId", "=", destinationId)
      .where("deletedAt", "is", null)
      .execute(),
  ]);
  return buildSafeRenamedFileName(
    name,
    [
      ...files.map((file) => file.originalName),
      ...folders.map((folder) => folder.name),
    ],
    { keepExtension },
  );
};

const buildBatchFileMovePlan = async ({
  parent,
  itemId,
  destination,
  destinationKey,
  storagePaths,
}: {
  parent: ClaimedStorageMutation;
  itemId: string;
  destination: { id: string; isLockedRoot: boolean };
  destinationKey: string;
  storagePaths: WorkerStoragePaths;
}) => {
  const db = getDb();
  const file = requireActiveBatchFile(
    await db
      .selectFrom("File")
      .selectAll()
      .where("id", "=", itemId)
      .executeTakeFirst(),
    parent.ownerUserId,
  );
  if (file.storageStatus === "missing") throw new Error("FILE_CONTENT_MISSING");
  if (file.folderId === destination.id) throw new Error("FILE_MOVE_NOOP");
  const [fileConflict, folderConflict] = await Promise.all([
    db
      .selectFrom("File")
      .select("id")
      .where("ownerUserId", "=", parent.ownerUserId)
      .where("folderId", "=", destination.id)
      .where("originalName", "=", file.originalName)
      .where("deletedAt", "is", null)
      .where("id", "!=", file.id)
      .limit(1)
      .executeTakeFirst(),
    db
      .selectFrom("Folder")
      .select("id")
      .where("ownerUserId", "=", parent.ownerUserId)
      .where("parentId", "=", destination.id)
      .where("name", "=", file.originalName)
      .where("deletedAt", "is", null)
      .executeTakeFirst(),
  ]);
  const conflict = [fileConflict, folderConflict].some(Boolean);
  if (conflict && !destination.isLockedRoot) {
    throw new Error("FILE_NAME_CONFLICT");
  }
  const name = conflict
    ? await freeLockedName(
        parent.ownerUserId,
        destination.id,
        file.originalName,
        {
          keepExtension: true,
        },
      )
    : file.originalName;
  const targetKey = path.posix.join(destinationKey, name);
  const checksum = await resolveBatchFileChecksum(storagePaths.filesRoot, file);
  return {
    operations: [
      {
        action: "update" as const,
        entityType: "file" as const,
        entityId: file.id,
        preRevision: file.storageRevision,
        data: {
          folderId: destination.id,
          storageKey: targetKey,
          contentChecksum: checksum ?? null,
          ...(name !== file.originalName ? { originalName: name } : {}),
        },
      },
    ],
    steps: [
      {
        action: "rename" as const,
        sourceKey: file.storageKey,
        targetKey,
        expectedNodeType: "file" as const,
        expectedSizeBytes: file.sizeBytes,
        expectedChecksum: checksum,
      },
    ],
    entities: [
      {
        entityType: "file" as const,
        entityId: file.id,
        preRevision: file.storageRevision,
        postRevision: file.storageRevision + 1,
        beforeJson: {
          folderId: file.folderId,
          storageKey: file.storageKey,
          originalName: file.originalName,
        },
        afterJson: {
          folderId: destination.id,
          storageKey: targetKey,
          originalName: name,
        },
      },
    ],
  };
};

const createBatchTargetStorageKey = (
  sourceKey: string,
  targetKey: string,
  storageKey: string,
) => {
  const relative = path.posix.relative(sourceKey, storageKey);
  if (
    [
      !relative,
      relative === "..",
      relative.startsWith("../"),
      path.posix.isAbsolute(relative),
    ].some(Boolean)
  ) {
    throw new Error("Folder file escaped its journaled source root.");
  }
  return path.posix.join(targetKey, relative);
};

const captureBatchFolderTreeManifest = async ({
  sourceKey,
  descendantKeys,
  files,
  storagePaths,
}: {
  sourceKey: string;
  descendantKeys: string[];
  files: Array<{
    id: string;
    storageKey: string;
    storageStatus: string;
    sizeBytes: bigint;
    contentChecksum: string | null;
  }>;
  storagePaths: WorkerStoragePaths;
}) => {
  const relativeKey = (storageKey: string) => {
    const relative = path.posix.relative(sourceKey, storageKey);
    if (
      !relative ||
      relative === ".." ||
      relative.startsWith("../") ||
      path.posix.isAbsolute(relative)
    ) {
      throw new StorageMutationAmbiguityError(
        "Folder member storage path escaped its journaled source root.",
      );
    }
    return relative;
  };
  const checksums = new Map<string, string>();
  const digest = await captureTreeManifest(
    resolveMutationStoragePath(storagePaths.filesRoot, sourceKey),
    async () => {
      const entries: CapturedTreeEntry[] = descendantKeys.map((storageKey) => ({
        kind: "directory",
        relativeKey: relativeKey(storageKey),
      }));
      for (const file of files) {
        const content = await readBatchFileContent(
          storagePaths.filesRoot,
          file,
        );
        // A file marked missing must not hold up its whole folder.
        if (!content) continue;
        const { checksum, sizeBytes } = content;
        if (!checksum) {
          throw new StorageMutationAmbiguityError(
            "Folder file checksum is ambiguous.",
          );
        }
        // Damaged bytes are not the content a lost file is known by.
        if (file.storageStatus !== "missing") checksums.set(file.id, checksum);
        entries.push({
          kind: "file",
          relativeKey: relativeKey(file.storageKey),
          sizeBytes,
          checksum,
        });
      }
      return entries;
    },
  );
  return { digest, checksums };
};

const buildBatchFolderMovePlan = async ({
  parent,
  itemId,
  destination,
  destinationKey,
  layout,
  storagePaths,
}: {
  parent: ClaimedStorageMutation;
  itemId: string;
  destination: { id: string; storageRevision: number; isLockedRoot: boolean };
  destinationKey: string;
  layout: Awaited<ReturnType<typeof buildFolderKeyResolver>>;
  storagePaths: WorkerStoragePaths;
}) => {
  const db = getDb();
  const folder = layout.folderMap.get(itemId);
  if (
    [
      !folder,
      folder?.isFilesRoot,
      folder?.isLockedRoot,
      folder?.deletedAt,
      folder?.id === destination.id,
    ].some(Boolean)
  ) {
    throw new Error("FOLDER_NOT_FOUND");
  }
  if (folder!.parentId === destination.id) throw new Error("FOLDER_MOVE_NOOP");
  const { descendantIds } = layout;
  const [folderConflict, fileConflict] = await Promise.all([
    db
      .selectFrom("Folder")
      .select("id")
      .where("ownerUserId", "=", parent.ownerUserId)
      .where("parentId", "=", destination.id)
      .where("name", "=", folder!.name)
      .where("deletedAt", "is", null)
      .where("id", "!=", folder!.id)
      .executeTakeFirst(),
    db
      .selectFrom("File")
      .select("id")
      .where("ownerUserId", "=", parent.ownerUserId)
      .where("folderId", "=", destination.id)
      .where("originalName", "=", folder!.name)
      .where("deletedAt", "is", null)
      .limit(1)
      .executeTakeFirst(),
  ]);
  const conflict = [folderConflict, fileConflict].some(Boolean);
  if (conflict && !destination.isLockedRoot) {
    throw new Error("FOLDER_NAME_CONFLICT");
  }
  const name = conflict
    ? await freeLockedName(parent.ownerUserId, destination.id, folder!.name, {
        keepExtension: false,
      })
    : folder!.name;
  const sourceKey = layout.resolve(folder!.id);
  const targetKey = path.posix.join(destinationKey, name);
  const files = await db
    .selectFrom("File")
    .selectAll()
    .where("ownerUserId", "=", parent.ownerUserId)
    .where("folderId", "in", [folder!.id, ...descendantIds])
    .where("deletedAt", "is", null)
    .execute();
  const targetStorageKey = (storageKey: string) =>
    createBatchTargetStorageKey(sourceKey, targetKey, storageKey);
  const descendants = [...descendantIds].map((id) => layout.folderMap.get(id)!);
  const { digest, checksums } = await captureBatchFolderTreeManifest({
    sourceKey,
    descendantKeys: descendants.map((descendant) =>
      layout.resolve(descendant.id),
    ),
    files,
    storagePaths,
  });
  // The moved folder's own change goes last; everything before it sits
  // inside that folder and may commit in chunks.
  const bulkOperationsEnd = descendants.length + files.length;
  return {
    bulkOperationsEnd,
    operations: [
      ...descendants.map((descendant): StorageMetadataOperation => ({
        action: "update",
        entityType: "folder",
        entityId: descendant.id,
        preRevision: descendant.storageRevision,
        data: {},
      })),
      ...files.map((file): StorageMetadataOperation => ({
        action: "update",
        entityType: "file",
        entityId: file.id,
        preRevision: file.storageRevision,
        data: {
          storageKey: targetStorageKey(file.storageKey),
          ...(!file.contentChecksum && checksums.has(file.id)
            ? { contentChecksum: checksums.get(file.id)! }
            : {}),
        },
      })),
      {
        action: "update" as const,
        entityType: "folder" as const,
        entityId: folder!.id,
        preRevision: folder!.storageRevision,
        data: {
          parentId: destination.id,
          ...(name !== folder!.name ? { name } : {}),
        },
      },
    ],
    steps: [
      {
        action: "rename" as const,
        sourceKey,
        targetKey,
        expectedNodeType: "directory" as const,
        treeManifestDigest: digest,
      },
    ],
    entities: [
      {
        entityType: "folder" as const,
        entityId: folder!.id,
        preRevision: folder!.storageRevision,
        postRevision: folder!.storageRevision + 1,
        beforeJson: { parentId: folder!.parentId, name: folder!.name },
        afterJson: { parentId: destination.id, name },
      },
      ...descendants.map((descendant) => ({
        entityType: "folder" as const,
        entityId: descendant.id,
        preRevision: descendant.storageRevision,
        postRevision: descendant.storageRevision + 1,
        beforeJson: { parentId: descendant.parentId },
        afterJson: {},
      })),
      ...files.map((file) => ({
        entityType: "file" as const,
        entityId: file.id,
        preRevision: file.storageRevision,
        postRevision: file.storageRevision + 1,
        beforeJson: { storageKey: file.storageKey },
        afterJson: { storageKey: targetStorageKey(file.storageKey) },
      })),
      {
        entityType: "folder" as const,
        entityId: destination.id,
        preRevision: destination.storageRevision,
        postRevision: destination.storageRevision,
        beforeJson: null,
        afterJson: null,
      },
    ],
  };
};

const runBatchMoveChild = async ({
  parent,
  leaseOwner,
  ordinal,
  item,
  destinationFolderId,
  storagePaths,
  children,
}: {
  parent: ClaimedStorageMutation;
  leaseOwner: string;
  ordinal: number;
  item: { id: string; kind: "file" | "folder" };
  destinationFolderId: string;
  storagePaths: WorkerStoragePaths;
  children: BatchChildren;
}) => {
  const childKey = batchChildKey(parent, ordinal);
  const expectedKind = item.kind === "file" ? "file_move" : "folder_move";
  const requestHashPayload = buildStorageMutationChildRequestHashPayload({
    operation: "batch_move",
    item,
    destinationFolderId,
  });
  const existing = children.byKey.get(childKey);
  if (existing) {
    const replay = resolveExistingBatchChild({
      parent,
      existing,
      expectedKind,
      requestHashPayload,
      item,
    });
    if (existing.id === children.latestId) {
      await recordBatchMoveAccess(parent.ownerUserId, item);
    }
    return replay;
  }
  await renewParent(parent, leaseOwner);
  const destination = await requireBatchDestination(
    destinationFolderId,
    parent.ownerUserId,
  );
  const layout = await buildFolderKeyResolver(
    parent.ownerUserId,
    destination.id,
    item.kind === "folder" ? item.id : undefined,
  );
  const destinationKey = layout.resolve(destination.id);
  const plan =
    item.kind === "file"
      ? await buildBatchFileMovePlan({
          parent,
          itemId: item.id,
          destination,
          destinationKey,
          storagePaths,
        })
      : await buildBatchFolderMovePlan({
          parent,
          itemId: item.id,
          destination,
          destinationKey,
          layout,
          storagePaths,
        });

  const child = await runWorkerStorageMutation({
    mutationId: `${parent.id}-${ordinal}`,
    parentId: parent.id,
    kind: expectedKind,
    ownerUserId: parent.ownerUserId,
    idempotencyKey: childKey,
    metadataOperations: plan.operations,
    details:
      "bulkOperationsEnd" in plan
        ? { bulkOperationsEnd: plan.bulkOperationsEnd }
        : undefined,
    steps: plan.steps,
    entities: plan.entities,
    storagePaths,
    requestHashPayload,
  });
  await recordBatchMoveAccess(parent.ownerUserId, item);
  await renewParent(parent, leaseOwner);
  return {
    childId: child.id,
    result: { ...item, status: "moved" },
  };
};

const clearTrashResult = (
  item: { id: string; kind: "file" | "folder" },
  deletedFolderCount: number,
  deletedFileCount: number,
) => ({
  id: item.id,
  kind: item.kind,
  status: "purged",
  deletedFolderCount,
  deletedFileCount,
});

const skippedTrashResult = (item: { id: string; kind: "file" | "folder" }) => ({
  id: item.id,
  kind: item.kind,
  status: "skipped",
  deletedFolderCount: 0,
  deletedFileCount: 0,
});

const batchMoveFailureMessages: Record<string, string> = {
  DESTINATION_FOLDER_NOT_FOUND: "That folder does not exist.",
  FILE_CONTENT_MISSING:
    "This file's content is missing from storage. Upload the file again to repair it.",
  FILE_NOT_FOUND: "That file does not exist.",
  FILE_MOVE_NOOP: "That file is already in that location.",
  FILE_NAME_CONFLICT:
    "An active file or folder already uses that name in this location.",
  FOLDER_NOT_FOUND: "That folder does not exist.",
  FOLDER_MOVE_NOOP: "That folder is already in that location.",
  FOLDER_MOVE_CYCLE:
    "A folder cannot be moved into itself or one of its descendants.",
  FOLDER_NAME_CONFLICT:
    "An active file or folder already uses that name in this location.",
};

const clearTrashReplayResult = (
  item: { id: string; kind: "file" | "folder" },
  resultJson: JsonValue | null,
) => {
  const counts = resultJson as {
    deletedFolderCount?: number;
    deletedFileCount?: number;
  } | null;
  return clearTrashResult(
    item,
    counts?.deletedFolderCount ?? 0,
    counts?.deletedFileCount ?? (item.kind === "file" ? 1 : 0),
  );
};

const resolveExistingClearTrashChild = async ({
  parent,
  childKey,
  expectedKind,
  requestHashPayload,
  item,
}: {
  parent: ClaimedStorageMutation;
  childKey: string;
  expectedKind: "file_purge" | "folder_purge";
  requestHashPayload: unknown;
  item: TrashPurgeItem;
}) => {
  const existing = await getDb()
    .selectFrom("StorageMutation")
    .selectAll()
    .where("idempotencyKey", "=", childKey)
    .executeTakeFirst();
  if (!existing) return null;
  const identityMatches = [
    existing.parentId === parent.id,
    existing.kind === expectedKind,
    existing.ownerUserId === parent.ownerUserId,
    existing.requestHash === hashWorkerStorageRequest(requestHashPayload),
  ].every(Boolean);
  if (!identityMatches) {
    throw new Error("Clear-trash child idempotency identity mismatch.");
  }
  if (existing.status === "recovery_required") {
    throw new ParentChildRecoveryRequiredError(existing.id);
  }
  if (existing.status !== "succeeded") {
    throw new Error("Child purge is still recovering.");
  }
  return {
    childId: existing.id,
    result: clearTrashReplayResult(item, existing.resultJson),
  };
};

const findPriorPurge = (entityType: "file" | "folder", entityId: string) =>
  getDb()
    .selectFrom("StorageMutationEntity")
    .innerJoin(
      "StorageMutation",
      "StorageMutation.id",
      "StorageMutationEntity.mutationId",
    )
    .select(["StorageMutation.id", "StorageMutation.resultJson"])
    .where("StorageMutationEntity.entityType", "=", entityType)
    .where("StorageMutationEntity.entityId", "=", entityId)
    .where("StorageMutation.kind", "=", `${entityType}_purge`)
    .where("StorageMutation.status", "=", "succeeded")
    .limit(1)
    .executeTakeFirst();

const resolvePriorFilePurge = async (item: {
  id: string;
  kind: "file" | "folder";
}) => {
  const prior = await findPriorPurge("file", item.id);
  if (!prior) throw new Error("Missing clear-trash file is ambiguous.");
  return {
    childId: prior.id,
    result: clearTrashResult(item, 0, 1),
  };
};

const resolvePriorFolderPurge = async (item: {
  id: string;
  kind: "file" | "folder";
}) => {
  const prior = await findPriorPurge("folder", item.id);
  if (!prior) throw new Error("Missing clear-trash folder is ambiguous.");
  const counts = prior.resultJson as {
    deletedFolderCount?: number;
    deletedFileCount?: number;
  } | null;
  if (
    typeof counts?.deletedFolderCount !== "number" ||
    typeof counts.deletedFileCount !== "number"
  ) {
    throw new Error("Missing clear-trash folder counts are ambiguous.");
  }
  return {
    childId: prior.id,
    result: clearTrashResult(
      item,
      counts.deletedFolderCount,
      counts.deletedFileCount,
    ),
  };
};

const buildClearTrashFilePlan = async ({
  parent,
  ordinal,
  item,
  storagePaths,
}: {
  parent: ClaimedStorageMutation;
  ordinal: number;
  item: TrashPurgeItem;
  storagePaths: WorkerStoragePaths;
}) => {
  const db = getDb();
  const file = await db
    .selectFrom("File")
    .selectAll()
    .where("id", "=", item.id)
    .executeTakeFirst();
  if (!file) return { replay: await resolvePriorFilePurge(item) };
  assertRetentionEligibility(parent, item, file);
  if (file.ownerUserId !== parent.ownerUserId || !file.deletedAt) {
    throw new Error("Clear-trash file is no longer deleted.");
  }
  const content = await readBatchFileContent(storagePaths.filesRoot, file);
  const quarantineKey = path.posix.join(
    "tmp",
    "quarantine",
    parent.id,
    String(ordinal),
    file.id,
  );
  const [derivatives, versions] = await Promise.all([
    db
      .selectFrom("MediaDerivative")
      .selectAll()
      .where("fileId", "=", file.id)
      .where("storageKey", "is not", null)
      .execute(),
    findFileVersions([file.id]).then((stored) =>
      buildFileVersionPurge(storagePaths.filesRoot, stored),
    ),
  ]);
  const derivativeChecksums = new Map(
    await Promise.all(
      derivatives.flatMap((derivative) =>
        derivative.storageKey
          ? [
              checksumIfPresent(
                storagePaths.filesRoot,
                derivative.storageKey,
              ).then((value) => [derivative.id, value] as const),
            ]
          : [],
      ),
    ),
  );
  return {
    replay: null,
    operations: [
      ...versions.operations,
      ...derivatives.map((derivative): StorageMetadataOperation => ({
        action: "delete",
        entityType: "derivative",
        entityId: derivative.id,
        preRevision: derivative.storageRevision,
      })),
      {
        action: "delete" as const,
        entityType: "file" as const,
        entityId: file.id,
        preRevision: file.storageRevision,
      },
      ...(file.trashEntryId
        ? [
            {
              action: "delete_trash_entry" as const,
              entityId: file.trashEntryId,
            },
          ]
        : []),
    ],
    steps: [
      ...(content
        ? [
            {
              action: "rename" as const,
              sourceKey: file.storageKey,
              targetKey: quarantineKey,
              expectedNodeType: "file" as const,
              expectedSizeBytes: content.sizeBytes,
              expectedChecksum: content.checksum,
            },
            {
              action: "delete_file" as const,
              targetKey: quarantineKey,
              expectedNodeType: "file" as const,
              expectedSizeBytes: content.sizeBytes,
              expectedChecksum: content.checksum,
            },
          ]
        : []),
      ...derivatives.flatMap((derivative): StorageMutationStepInput[] =>
        derivative.storageKey
          ? [
              {
                action: "delete_file",
                targetKey: derivative.storageKey,
                expectedNodeType: "file",
                expectedSizeBytes: derivative.sizeBytes,
                expectedChecksum: derivativeChecksums.get(derivative.id),
              },
            ]
          : [],
      ),
      ...versions.steps,
    ],
    entities: [
      ...versions.entities,
      ...derivatives.map((derivative) => ({
        entityType: "derivative" as const,
        entityId: derivative.id,
        preRevision: derivative.storageRevision,
        postRevision: derivative.storageRevision + 1,
        beforeJson: { storageKey: derivative.storageKey },
        afterJson: null,
      })),
      {
        entityType: "file" as const,
        entityId: file.id,
        preRevision: file.storageRevision,
        postRevision: file.storageRevision + 1,
        beforeJson: { storageKey: file.storageKey },
        afterJson: null,
      },
    ],
    deletedFolderCount: 0,
    deletedFileCount: 1,
  };
};

const trashFolderDepthResolver = (
  folders: Array<{ id: string; parentId: string | null }>,
) => {
  const folderMap = new Map(folders.map((folder) => [folder.id, folder]));
  return (folderId: string) => {
    let value = 0;
    let current = folderMap.get(folderId);
    const seen = new Set<string>();
    while (current?.parentId && folderMap.has(current.parentId)) {
      if (seen.has(current.id)) throw new Error("Legacy trash folder cycle.");
      seen.add(current.id);
      value += 1;
      current = folderMap.get(current.parentId);
    }
    return value;
  };
};

const buildTrashFolderOperations = ({
  rootTrashEntryId,
  folders,
  files,
  derivatives,
  versionOperations,
}: {
  rootTrashEntryId: string;
  folders: Array<{
    id: string;
    parentId: string | null;
    storageRevision: number;
  }>;
  files: Array<{ id: string; storageRevision: number }>;
  derivatives: Array<{ id: string; storageRevision: number }>;
  versionOperations: StorageMetadataOperation[];
}): StorageMetadataOperation[] => {
  const depth = trashFolderDepthResolver(folders);
  // The top folders and the trash entry go last; see trashFolderBulkEnd.
  return [
    ...versionOperations,
    ...derivatives.map((derivative) => ({
      action: "delete" as const,
      entityType: "derivative" as const,
      entityId: derivative.id,
      preRevision: derivative.storageRevision,
    })),
    ...files.map((file) => ({
      action: "delete" as const,
      entityType: "file" as const,
      entityId: file.id,
      preRevision: file.storageRevision,
    })),
    ...[...folders]
      .sort((left, right) => depth(right.id) - depth(left.id))
      .map((folder) => ({
        action: "delete" as const,
        entityType: "folder" as const,
        entityId: folder.id,
        preRevision: folder.storageRevision,
      })),
    { action: "delete_trash_entry", entityId: rootTrashEntryId },
  ];
};

// Everything before the top folders sits inside them and may commit in chunks.
const trashFolderBulkEnd = (
  operations: StorageMetadataOperation[],
  folders: Array<{ id: string; parentId: string | null }>,
) => {
  const depth = trashFolderDepthResolver(folders);
  const tops = folders.filter((folder) => depth(folder.id) === 0).length;
  return operations.length - tops - 1;
};

const buildLegacyTrashTreeSteps = async ({
  parent,
  ordinal,
  files,
  storagePaths,
}: {
  parent: ClaimedStorageMutation;
  ordinal: number;
  files: Array<{
    id: string;
    storageKey: string;
    sizeBytes: bigint;
    contentChecksum: string | null;
  }>;
  storagePaths: WorkerStoragePaths;
}) => {
  const steps: StorageMutationStepInput[] = [];
  const quarantineRoot = path.posix.join(
    "tmp",
    "quarantine",
    parent.id,
    String(ordinal),
  );
  for (const file of files) {
    const checksum = await resolveBatchFileChecksum(
      storagePaths.filesRoot,
      file,
    );
    const targetKey = path.posix.join(quarantineRoot, file.id);
    steps.push(
      {
        action: "rename",
        sourceKey: file.storageKey,
        targetKey,
        expectedNodeType: "file",
        expectedSizeBytes: file.sizeBytes,
        expectedChecksum: checksum,
      },
      {
        action: "delete_file",
        targetKey,
        expectedNodeType: "file",
        expectedSizeBytes: file.sizeBytes,
        expectedChecksum: checksum,
      },
    );
  }
  return steps;
};

const buildIsolatedTrashTreeSteps = ({
  parent,
  ordinal,
  trashEntry,
}: {
  parent: ClaimedStorageMutation;
  ordinal: number;
  trashEntry: {
    storageRootKey: string;
    treeManifestDigest: string | null;
  };
}) => {
  if (!trashEntry.treeManifestDigest) {
    throw new StorageMutationAmbiguityError(
      "Isolated trash tree lacks its captured manifest.",
    );
  }
  const quarantineRoot = path.posix.join(
    "tmp",
    "quarantine",
    parent.id,
    String(ordinal),
  );
  return [
    {
      action: "rename" as const,
      sourceKey: trashEntry.storageRootKey,
      targetKey: quarantineRoot,
      expectedNodeType: "directory" as const,
      treeManifestDigest: trashEntry.treeManifestDigest,
    },
    {
      action: "delete_tree" as const,
      targetKey: quarantineRoot,
      expectedNodeType: "directory" as const,
      treeManifestDigest: trashEntry.treeManifestDigest,
    },
  ];
};

const appendDerivativePurgeSteps = async ({
  steps,
  derivatives,
  storagePaths,
}: {
  steps: StorageMutationStepInput[];
  derivatives: Array<{
    storageKey: string | null;
    sizeBytes: bigint | null;
  }>;
  storagePaths: WorkerStoragePaths;
}) => {
  for (const derivative of derivatives) {
    if (!derivative.storageKey) continue;
    steps.push({
      action: "delete_file",
      targetKey: derivative.storageKey,
      expectedNodeType: "file",
      expectedSizeBytes: derivative.sizeBytes,
      expectedChecksum: await checksumIfPresent(
        storagePaths.filesRoot,
        derivative.storageKey,
      ),
    });
  }
};

const buildClearTrashFolderPlan = async ({
  parent,
  ordinal,
  item,
  storagePaths,
}: {
  parent: ClaimedStorageMutation;
  ordinal: number;
  item: TrashPurgeItem;
  storagePaths: WorkerStoragePaths;
}) => {
  const db = getDb();
  const root = await db
    .selectFrom("Folder")
    .leftJoin("TrashEntry", "TrashEntry.id", "Folder.trashEntryId")
    .select([
      "Folder.ownerUserId",
      "Folder.deletedAt",
      "Folder.storageRevision",
      "Folder.trashEntryId",
      "TrashEntry.storageRootKey",
      "TrashEntry.treeManifestDigest",
      "TrashEntry.layoutVersion",
    ])
    .where("Folder.id", "=", item.id)
    .executeTakeFirst();
  if (!root) return { replay: await resolvePriorFolderPurge(item) };
  assertRetentionEligibility(parent, item, root);
  const validIdentity = [
    root.ownerUserId === parent.ownerUserId,
    Boolean(root.deletedAt),
    Boolean(root.trashEntryId),
    Boolean(root.storageRootKey),
  ].every(Boolean);
  if (!validIdentity) throw new Error("Clear-trash folder identity changed.");
  const [folders, files] = await Promise.all([
    db
      .selectFrom("Folder")
      .selectAll()
      .where("trashEntryId", "=", root.trashEntryId)
      .execute(),
    db
      .selectFrom("File")
      .selectAll()
      .where("trashEntryId", "=", root.trashEntryId)
      .execute(),
  ]);
  const [derivatives, versions] = await Promise.all([
    findStoredMediaDerivatives(files.map((file) => file.id)),
    findFileVersions(files.map((file) => file.id)).then((stored) =>
      buildFileVersionPurge(storagePaths.filesRoot, stored),
    ),
  ]);
  const steps: StorageMutationStepInput[] =
    root.layoutVersion === "isolated"
      ? buildIsolatedTrashTreeSteps({
          parent,
          ordinal,
          trashEntry: {
            storageRootKey: root.storageRootKey!,
            treeManifestDigest: root.treeManifestDigest,
          },
        })
      : await buildLegacyTrashTreeSteps({
          parent,
          ordinal,
          files,
          storagePaths,
        });
  await appendDerivativePurgeSteps({ steps, derivatives, storagePaths });
  steps.push(...versions.steps);
  const operations = buildTrashFolderOperations({
    rootTrashEntryId: root.trashEntryId!,
    folders,
    files,
    derivatives,
    versionOperations: versions.operations,
  });
  return {
    replay: null,
    operations,
    bulkOperationsEnd: trashFolderBulkEnd(operations, folders),
    steps,
    entities: [
      ...versions.entities,
      ...derivatives.map((derivative) => ({
        entityType: "derivative" as const,
        entityId: derivative.id,
        preRevision: derivative.storageRevision,
        postRevision: derivative.storageRevision + 1,
        beforeJson: { storageKey: derivative.storageKey },
        afterJson: null,
      })),
      ...files.map((file) => ({
        entityType: "file" as const,
        entityId: file.id,
        preRevision: file.storageRevision,
        postRevision: file.storageRevision + 1,
        beforeJson: { storageKey: file.storageKey },
        afterJson: null,
      })),
      ...folders.map((folder) => ({
        entityType: "folder" as const,
        entityId: folder.id,
        preRevision: folder.storageRevision,
        postRevision: folder.storageRevision + 1,
        beforeJson: { deletedAt: folder.deletedAt?.toISOString() ?? null },
        afterJson: null,
      })),
    ],
    deletedFolderCount: folders.length,
    deletedFileCount: files.length,
  };
};

const runClearTrashChild = async ({
  parent,
  leaseOwner,
  ordinal,
  item,
  storagePaths,
}: {
  parent: ClaimedStorageMutation;
  leaseOwner: string;
  ordinal: number;
  item: TrashPurgeItem;
  storagePaths: WorkerStoragePaths;
}) => {
  const childKey = `${parent.idempotencyKey}:${ordinal}`;
  const expectedKind = item.kind === "file" ? "file_purge" : "folder_purge";
  const requestHashPayload = buildStorageMutationChildRequestHashPayload({
    operation: "clear_trash",
    item: { id: item.id, kind: item.kind },
  });
  const replay = await resolveExistingClearTrashChild({
    parent,
    childKey,
    expectedKind,
    requestHashPayload,
    item,
  });
  if (replay) return replay;
  const plan =
    item.kind === "file"
      ? await buildClearTrashFilePlan({
          parent,
          ordinal,
          item,
          storagePaths,
        })
      : await buildClearTrashFolderPlan({
          parent,
          ordinal,
          item,
          storagePaths,
        });
  if (plan.replay) return plan.replay;

  const result = clearTrashResult(
    item,
    plan.deletedFolderCount,
    plan.deletedFileCount,
  );
  const child = await runWorkerStorageMutation({
    mutationId: `${parent.id}-${ordinal}`,
    parentId: parent.id,
    kind: expectedKind,
    ownerUserId: parent.ownerUserId,
    idempotencyKey: childKey,
    metadataOperations: plan.operations,
    details:
      "bulkOperationsEnd" in plan
        ? { bulkOperationsEnd: plan.bulkOperationsEnd }
        : undefined,
    steps: plan.steps,
    entities: plan.entities,
    storagePaths,
    resultJson: result as JsonValue,
    requestHashPayload,
  });
  await renewParent(parent, leaseOwner);
  return { childId: child.id, result };
};

// Parent recovery is an explicit state machine; splitting it obscures phase order.
// fallow-ignore-next-line complexity
const recoverStorageMutationParentInternal = async ({
  parent,
  leaseOwner,
  storagePaths,
}: {
  parent: ClaimedStorageMutation;
  leaseOwner: string;
  storagePaths: WorkerStoragePaths;
}) => {
  const intent = parent.intentJson as {
    cutoff?: unknown;
    destinationFolderId?: unknown;
    items?: unknown;
    source?: unknown;
    orderedItems?: unknown;
  };
  const existing = new Map(
    readChildren(parent.resultJson).map((child) => [child.ordinal, child]),
  );
  if (
    parent.kind === "batch_move" &&
    typeof intent.destinationFolderId === "string" &&
    Array.isArray(intent.items)
  ) {
    // Results are written once at the end: rewriting a growing list after
    // every item made large moves quadratic. A restart still skips moved
    // items through their child idempotency key, and a failed item changed
    // nothing, so trying it again is safe.
    const results: Array<Record<string, unknown>> = [];
    const children = await readBatchChildren(parent, intent.items.length);
    for (const [ordinal, raw] of intent.items.entries()) {
      const item = raw as { id?: unknown; kind?: unknown };
      if (
        typeof item.id !== "string" ||
        (item.kind !== "file" && item.kind !== "folder")
      ) {
        throw new Error("Invalid durable batch move intent.");
      }
      const prior = existing.get(ordinal);
      if (prior) {
        results.push(prior.result);
        continue;
      }
      try {
        const child = await runBatchMoveChild({
          parent,
          leaseOwner,
          ordinal,
          item: { id: item.id, kind: item.kind },
          destinationFolderId: intent.destinationFolderId,
          storagePaths,
          children,
        });
        results.push(child.result);
      } catch (error) {
        const message =
          error instanceof Error ? error.message : "Unexpected server error.";
        const code =
          error &&
          typeof error === "object" &&
          "code" in error &&
          typeof error.code === "string"
            ? error.code
            : message;
        if (
          ![
            "DESTINATION_FOLDER_NOT_FOUND",
            "FILE_CONTENT_MISSING",
            "FILE_NOT_FOUND",
            "FILE_MOVE_NOOP",
            "FILE_NAME_CONFLICT",
            "FOLDER_NOT_FOUND",
            "FOLDER_MOVE_NOOP",
            "FOLDER_MOVE_CYCLE",
            "FOLDER_NAME_CONFLICT",
          ].includes(code)
        ) {
          throw error;
        }
        results.push({
          id: item.id,
          kind: item.kind,
          status: "failed",
          code,
          error: batchMoveFailureMessages[code] ?? message,
          retryable: ["FILE_NAME_CONFLICT", "FOLDER_NAME_CONFLICT"].includes(
            code,
          ),
        });
      }
    }
    const movedCount = results.filter((item) => item.status === "moved").length;
    await completeStorageMutationParent({
      parentId: parent.id,
      leaseOwner,
      leaseToken: parent.leaseToken,
      resultJson: {
        movedCount,
        failedCount: results.length - movedCount,
        results,
        destinationFolderId: intent.destinationFolderId,
        items: intent.items,
        source: intent.source === "paste" ? "paste" : "direct",
      } as JsonValue,
    });
    return true;
  }

  if (
    (parent.kind === "clear_trash" || parent.kind === "trash_retention") &&
    Array.isArray(intent.orderedItems)
  ) {
    const orderedItems: TrashPurgeItem[] =
      parent.kind === "trash_retention"
        ? parseTrashRetentionIntent(intent.cutoff, intent.orderedItems)
        : parseClearTrashIntent(intent.orderedItems);
    let deletedFolderCount = 0;
    let deletedFileCount = 0;
    for (const [ordinal, item] of orderedItems.entries()) {
      const prior = existing.get(ordinal);
      let child: Pick<ParentChild, "childId" | "result">;
      if (prior) {
        child = { childId: prior.childId, result: prior.result };
      } else {
        try {
          child = await runClearTrashChild({
            parent,
            leaseOwner,
            ordinal,
            item,
            storagePaths,
          });
        } catch (error) {
          if (!(error instanceof TrashItemIdentityChangedError)) throw error;
          child = { childId: null, result: skippedTrashResult(item) };
        }
        await recordChild({
          parent,
          leaseOwner,
          ordinal,
          ...child,
        });
      }
      deletedFolderCount += Number(child.result.deletedFolderCount ?? 0);
      deletedFileCount += Number(child.result.deletedFileCount ?? 0);
    }
    await completeStorageMutationParent({
      parentId: parent.id,
      leaseOwner,
      leaseToken: parent.leaseToken,
      resultJson: { deletedFolderCount, deletedFileCount },
    });
    return true;
  }

  throw new Error("Unsupported storage mutation parent intent.");
};

export const recoverStorageMutationParent = async (input: {
  parent: ClaimedStorageMutation;
  leaseOwner: string;
  storagePaths: WorkerStoragePaths;
}) => {
  let renewalFailure: unknown;
  const timer = setInterval(() => {
    void renewParent(input.parent, input.leaseOwner).catch((error) => {
      renewalFailure = error;
    });
  }, 10_000);
  timer.unref();
  try {
    const result = await recoverStorageMutationParentInternal(input);
    if (renewalFailure) throw renewalFailure;
    return result;
  } finally {
    clearInterval(timer);
  }
};
