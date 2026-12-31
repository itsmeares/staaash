import { inChunks } from "./chunks";
import { type Database, type Db, type Insertable, sql } from "./client";
import { listTreeBlockers } from "./folder-tree-change";
import { StorageMutationConflictError } from "./storage-mutation-conflict";

export const STORAGE_CHANGES_CHANNEL = "storage_changes";
export const STORAGE_CHANGE_RETENTION_DAYS = 90;
// One instance-wide key; pg_advisory_xact_lock takes a bigint.
const STORAGE_CHANGES_LOCK = 0x5354_4348n;

export type StorageChangeKind =
  | "created"
  | "updated"
  | "moved"
  | "trashed"
  | "restored"
  | "deleted";

type ItemState = {
  type: "file" | "folder";
  id: string;
  /** Inside Locked, which the change feed never shows. */
  locked: boolean;
  parentId: string | null;
  name: string;
  path: string;
  deletedAt: Date | null;
  sizeBytes: bigint | null;
  contentChecksum: string | null;
  storageRevision: number;
  clientModifiedAt: Date | null;
};

export type StorageItemSnapshot = Map<string, ItemState>;

const keyOf = (type: string, id: string) => `${type}:${id}`;

/** Folder paths below the files root, keyed by folder id. */
const readFolderPaths = async (tx: Db, folderIds: string[]) => {
  if (folderIds.length === 0) return new Map<string, string>();
  const rows = (
    await sql<{ id: string; path: string | null }>`
    WITH RECURSIVE up AS (
      SELECT id AS start, id, "parentId", name, "isFilesRoot", 0 AS depth
      FROM "Folder" WHERE id = ANY(${folderIds}::text[])
      UNION ALL
      SELECT up.start, f.id, f."parentId", f.name, f."isFilesRoot", up.depth + 1
      FROM "Folder" f JOIN up ON f.id = up."parentId"
      WHERE up.depth < 1000
    )
    SELECT start AS id,
      string_agg(name, '/' ORDER BY depth DESC) FILTER (WHERE NOT "isFilesRoot") AS path
    FROM up GROUP BY start
  `.execute(tx)
  ).rows;
  return new Map(rows.map((row) => [row.id, row.path ?? ""]));
};

const join = (parent: string | undefined, name: string) =>
  parent ? `${parent}/${name}` : name;

/** Reads the files and folders a mutation touches, with their logical paths. */
export const readStorageItemSnapshot = async (
  tx: Db,
  mutationId: string,
  only: ReadonlySet<string> | null = null,
): Promise<StorageItemSnapshot> => {
  const entities = only
    ? [...only].flatMap((key) => {
        const entityType = key.slice(0, key.indexOf(":"));
        const entityId = key.slice(entityType.length + 1);
        return entityType === "file" || entityType === "folder"
          ? [{ entityType, entityId }]
          : [];
      })
    : await tx
        .selectFrom("StorageMutationEntity")
        .select(["entityType", "entityId"])
        .where("mutationId", "=", mutationId)
        .where("entityType", "in", ["file", "folder"])
        .execute();
  const ids = (type: string) =>
    entities.filter((e) => e.entityType === type).map((e) => e.entityId);
  const files = await tx
    .selectFrom("File")
    .leftJoin("Folder", "Folder.id", "File.folderId")
    .leftJoin("TrashEntry", "TrashEntry.id", "File.trashEntryId")
    .select([
      "File.id",
      "File.folderId",
      "Folder.locked as folderLocked",
      "TrashEntry.locked as trashLocked",
      "File.originalName",
      "File.deletedAt",
      "File.sizeBytes",
      "File.contentChecksum",
      "File.storageRevision",
      "File.clientModifiedAt",
    ])
    .where("File.id", "in", ids("file"))
    .execute();
  const folders = await tx
    .selectFrom("Folder")
    .leftJoin("TrashEntry", "TrashEntry.id", "Folder.trashEntryId")
    .select([
      "Folder.id",
      "Folder.parentId",
      "Folder.name",
      "Folder.locked",
      "TrashEntry.locked as trashLocked",
      "Folder.deletedAt",
      "Folder.storageRevision",
    ])
    .where("Folder.id", "in", ids("folder"))
    .where("Folder.isFilesRoot", "=", false)
    .execute();
  const paths = await readFolderPaths(tx, [
    ...new Set([
      ...folders.map((folder) => folder.id),
      ...files.flatMap((file) => (file.folderId ? [file.folderId] : [])),
    ]),
  ]);
  const snapshot: StorageItemSnapshot = new Map();
  for (const folder of folders) {
    snapshot.set(keyOf("folder", folder.id), {
      type: "folder",
      id: folder.id,
      // Trashed from Locked still counts once a purged parent cleared the mark.
      locked: folder.locked || (folder.trashLocked ?? false),
      parentId: folder.parentId,
      name: folder.name,
      path: paths.get(folder.id) ?? folder.name,
      deletedAt: folder.deletedAt,
      sizeBytes: null,
      contentChecksum: null,
      storageRevision: folder.storageRevision,
      clientModifiedAt: null,
    });
  }
  for (const file of files) {
    snapshot.set(keyOf("file", file.id), {
      type: "file",
      id: file.id,
      locked: (file.folderLocked ?? false) || (file.trashLocked ?? false),
      parentId: file.folderId,
      name: file.originalName,
      path: join(
        file.folderId ? paths.get(file.folderId) : undefined,
        file.originalName,
      ),
      deletedAt: file.deletedAt,
      sizeBytes: file.sizeBytes,
      contentChecksum: file.contentChecksum,
      storageRevision: file.storageRevision,
      clientModifiedAt: file.clientModifiedAt,
    });
  }
  return snapshot;
};

// One check per kind, in priority order; splitting them hides the order.
// fallow-ignore-next-line complexity
const kindOf = (
  before: ItemState | undefined,
  after: ItemState | undefined,
): StorageChangeKind | null => {
  if (!before) return after && !after.deletedAt ? "created" : null;
  if (!after) return "deleted";
  if (!before.deletedAt && after.deletedAt) return "trashed";
  if (before.deletedAt && !after.deletedAt) return "restored";
  if (after.deletedAt) return null;
  if (before.parentId !== after.parentId || before.name !== after.name) {
    return "moved";
  }
  // A folder rename bumps its files' revisions and paths; that is the
  // folder's move. A same-path revision bump is a replaced file, even with
  // the same bytes.
  if (
    before.contentChecksum !== after.contentChecksum ||
    before.sizeBytes !== after.sizeBytes ||
    before.clientModifiedAt?.getTime() !== after.clientModifiedAt?.getTime() ||
    (after.type === "file" &&
      before.storageRevision !== after.storageRevision &&
      before.path === after.path)
  ) {
    return "updated";
  }
  return null;
};

/**
 * Nothing inside Locked reaches the change feed. Going in reads as a delete
 * with reason "locked", so a device stops syncing the item without uploading
 * its copy again. Coming out reads as a move from nowhere.
 */
const lockedTransition = (
  before: ItemState | undefined,
  after: ItemState | undefined,
) => {
  if (!before?.locked && !after?.locked) return "outside";
  if (before && after && !before.locked && !before.deletedAt) return "entered";
  if (before && after && !after.locked && !after.deletedAt) return "left";
  return "inside";
};

/** Returns the highest seq it wrote. */
const insertChanges = async (
  tx: Db,
  rows: Insertable<Database["StorageChange"]>[],
) => {
  let latestSeq = 0n;
  for (const chunk of inChunks(rows)) {
    const inserted = await tx
      .insertInto("StorageChange")
      .values(chunk)
      .returning("seq")
      .execute();
    for (const { seq } of inserted) if (seq > latestSeq) latestSeq = seq;
  }
  return latestSeq;
};

/**
 * Appends one change per top-level item the mutation touched. Returns
 * whether anything went into Locked.
 */
export const appendStorageChanges = async (
  tx: Db,
  {
    mutationId,
    ownerUserId,
    before,
    only = null,
  }: {
    mutationId: string;
    ownerUserId: string;
    before: StorageItemSnapshot;
    only?: ReadonlySet<string> | null;
  },
) => {
  const after = await readStorageItemSnapshot(tx, mutationId, only);
  const kinds = new Map<string, StorageChangeKind>();
  const transitions = new Map<string, "entered" | "left">();
  for (const key of new Set([...before.keys(), ...after.keys()])) {
    const transition = lockedTransition(before.get(key), after.get(key));
    if (transition === "inside") continue;
    if (transition === "outside") {
      const kind = kindOf(before.get(key), after.get(key));
      if (kind) kinds.set(key, kind);
      continue;
    }
    transitions.set(key, transition);
    kinds.set(key, transition === "entered" ? "deleted" : "moved");
  }
  // A child that moved, trashed, restored, or vanished with its folder is
  // covered by the folder's entry; so is a child that went in or out of
  // Locked with it.
  const coveredByParent = (key: string, kind: StorageChangeKind) => {
    const previous = before.get(key);
    const current = after.get(key) ?? previous!;
    const parentKey = keyOf("folder", current.parentId ?? "");
    return (
      kind !== "created" &&
      kind !== "updated" &&
      previous?.parentId === current.parentId &&
      kinds.get(parentKey) === kind &&
      transitions.get(parentKey) === transitions.get(key)
    );
  };
  const changes = [...kinds].flatMap(([key, kind]) => {
    if (coveredByParent(key, kind)) return [];
    const transition = transitions.get(key);
    // A device only ever knew the item outside Locked.
    const current =
      transition === "entered"
        ? before.get(key)!
        : (after.get(key) ?? before.get(key)!);
    const previous = transition ? undefined : before.get(key);
    return [
      {
        kind,
        previous,
        current,
        reason: transition === "entered" ? "locked" : null,
      },
    ];
  });
  const enteredLocked = [...transitions.values()].includes("entered");
  if (changes.length === 0) return enteredLocked;
  // Parents come before their children, so a client can apply entries in order.
  changes.sort(
    (a, b) =>
      a.current.path.split("/").length - b.current.path.split("/").length,
  );
  // seq order is commit order: the lock holds until commit, so a reader that
  // sees seq N has already seen every smaller seq that will ever exist.
  await sql`SELECT pg_advisory_xact_lock(${STORAGE_CHANGES_LOCK})`.execute(tx);
  const mutation = await tx
    .selectFrom("StorageMutation")
    .select("originDeviceId")
    .where("id", "=", mutationId)
    .executeTakeFirst();
  const rows = changes.map(({ kind, previous, current, reason }) => ({
    ownerUserId,
    mutationId,
    kind,
    itemType: current.type,
    itemId: current.id,
    parentId: current.parentId,
    previousParentId:
      previous && previous.parentId !== current.parentId
        ? previous.parentId
        : null,
    path: current.path,
    previousPath:
      previous && previous.path !== current.path ? previous.path : null,
    name: current.name,
    sizeBytes: current.sizeBytes,
    contentChecksum: current.contentChecksum,
    storageRevision: current.storageRevision,
    clientModifiedAt: current.clientModifiedAt,
    originDeviceId: mutation?.originDeviceId ?? null,
    reason,
  }));
  const latestSeq = await insertChanges(tx, rows);
  await sql`SELECT pg_notify(${STORAGE_CHANGES_CHANNEL}, ${JSON.stringify({ ownerUserId, latestSeq: String(latestSeq) })})`.execute(
    tx,
  );
  return enteredLocked;
};

/**
 * Locked keeps no share links, favorites, or recent history, so nothing
 * outside it names what went in. Runs in the same commit as the move.
 */
export const forgetLockedItems = async (tx: Db, ownerUserId: string) => {
  const lockedFolders = sql`SELECT id FROM "Folder" WHERE "ownerUserId" = ${ownerUserId} AND locked`;
  const lockedFiles = sql`SELECT f.id FROM "File" f JOIN "Folder" parent ON parent.id = f."folderId" WHERE f."ownerUserId" = ${ownerUserId} AND parent.locked`;
  await sql`DELETE FROM "ShareLink" WHERE "createdByUserId" = ${ownerUserId} AND ("folderId" IN (${lockedFolders}) OR "fileId" IN (${lockedFiles}))`.execute(
    tx,
  );
  await sql`DELETE FROM "FavoriteFolder" WHERE "userId" = ${ownerUserId} AND "folderId" IN (${lockedFolders})`.execute(
    tx,
  );
  await sql`DELETE FROM "FavoriteFile" WHERE "userId" = ${ownerUserId} AND "fileId" IN (${lockedFiles})`.execute(
    tx,
  );
  await sql`DELETE FROM "RecentFolder" WHERE "userId" = ${ownerUserId} AND "folderId" IN (${lockedFolders})`.execute(
    tx,
  );
  await sql`DELETE FROM "RecentFile" WHERE "userId" = ${ownerUserId} AND "fileId" IN (${lockedFiles})`.execute(
    tx,
  );
};

const globalSeq = async (client: Db, order: "asc" | "desc") =>
  (
    await client
      .selectFrom("StorageChange")
      .select("seq")
      .orderBy("seq", order)
      .limit(1)
      .executeTakeFirst()
  )?.seq ?? null;

/** Zero, or far above every cursor handed out before the last restore. */
const changesStartAt = async (client: Db) =>
  (
    await client
      .selectFrom("Instance")
      .select("changesStartAt")
      .where("id", "=", "singleton")
      .executeTakeFirst()
  )?.changesStartAt ?? 0n;

const lastSeqHandedOut = async (client: Db) =>
  (
    await sql<{ last: bigint }>`
      SELECT last_value AS last FROM "StorageChange_seq_seq"`.execute(client)
  ).rows[0]!.last;

/** The cursor for "everything up to now". Cursors are instance-wide seqs. */
export const currentStorageChangeCursor = async (client: Db) =>
  (await globalSeq(client, "desc")) ?? (await changesStartAt(client));

export class StorageChangesExpiredError extends Error {
  /** `restored`: the drive went back to a backup since the cursor was read. */
  constructor(readonly restored: boolean) {
    super("The cursor is outside the current change log.");
  }
}

/**
 * Changes after `after`, oldest first. Run it in one REPEATABLE READ
 * transaction so the returned cursor matches the rows.
 */
export const readStorageChanges = async (
  client: Db,
  {
    ownerUserId,
    after,
    limit,
  }: { ownerUserId: string; after: bigint; limit: number },
) => {
  const oldest = await globalSeq(client, "asc");
  const head = await currentStorageChangeCursor(client);
  // Every cursor of this database is between the two. Any other is from before
  // a backup was put back.
  const restored =
    after < (await changesStartAt(client)) ||
    after > (await lastSeqHandedOut(client));
  // Anything before the oldest kept row was pruned.
  if (restored || after > head || (oldest !== null && after < oldest - 1n)) {
    throw new StorageChangesExpiredError(restored);
  }
  const rows = await client
    .selectFrom("StorageChange")
    .selectAll()
    .where("ownerUserId", "=", ownerUserId)
    .where("seq", ">", after)
    .where("seq", "<=", head)
    .orderBy("seq")
    .limit(limit + 1)
    .execute();
  const hasMore = rows.length > limit;
  const changes = rows.slice(0, limit);
  return {
    changes,
    hasMore,
    cursor: hasMore ? changes.at(-1)!.seq : head > after ? head : after,
  };
};

export const pruneStorageChanges = async (client: Db, now = new Date()) => {
  const newest = await globalSeq(client, "desc");
  if (newest === null) return;
  // The newest row stays so the table always marks how far back it reaches.
  await client
    .deleteFrom("StorageChange")
    .where("seq", "<", newest)
    .where(
      "createdAt",
      "<",
      new Date(now.getTime() - STORAGE_CHANGE_RETENTION_DAYS * 86_400_000),
    )
    .execute();
};

export type StorageSnapshotItem = {
  type: "folder" | "file";
  id: string;
  parentId: string | null;
  name: string;
  path: string;
  sizeBytes: bigint | null;
  contentChecksum: string | null;
  storageRevision: number;
  clientModifiedAt: Date | null;
  updatedAt: Date;
};

/**
 * One page of the live tree under `folderId` (the files root when null),
 * folders first. `after` is the last item of the previous page.
 */
export const readStorageSnapshotPage = async (
  tx: Db,
  {
    ownerUserId,
    folderId,
    after,
    limit,
  }: {
    ownerUserId: string;
    folderId: string | null;
    after: { type: "folder" | "file"; id: string } | null;
    limit: number;
  },
) => {
  const root = await tx
    .selectFrom("Folder")
    .select(["id", "deletedAt"])
    .where("ownerUserId", "=", ownerUserId)
    .where((eb) =>
      folderId
        ? eb.and({ id: folderId, locked: false })
        : eb("isFilesRoot", "=", true),
    )
    .executeTakeFirst();
  if (!root) return null;
  const [blocking] = (
    await sql<{ id: string; kind: string; status: string }>`
    WITH RECURSIVE tree AS (
      SELECT id FROM "Folder" WHERE id = ${root.id}
      UNION
      SELECT child.id FROM "Folder" child JOIN tree ON child."parentId" = tree.id
      -- Work inside Locked never shows here; a move in still blocks by its item.
      WHERE child."ownerUserId" = ${ownerUserId} AND NOT child.locked
    )
    SELECT mutation.id, mutation.kind, mutation.status FROM "StorageMutation" mutation
    WHERE mutation.status IN ('prepared', 'running', 'retrying', 'metadata_committed', 'finalizing', 'recovery_required')
      AND (
        (mutation."ownerUserId" = ${ownerUserId} AND EXISTS (
          SELECT 1 FROM "StorageMutationEntity" entity
          WHERE entity."mutationId" = mutation.id AND (
            (entity."entityType" = 'folder' AND entity."entityId" IN (SELECT id FROM tree))
            OR (entity."entityType" = 'file' AND EXISTS (
              SELECT 1 FROM "File" file WHERE file.id = entity."entityId"
                AND file."folderId" IN (SELECT id FROM tree)
            ))
          )
        )) OR (mutation.kind = 'legacy_recovery' AND (
          mutation."ownerUserId" = ${ownerUserId} OR EXISTS (
            SELECT 1 FROM "StorageMutationResource" resource
            WHERE resource."mutationId" = mutation.id
              AND resource."resourceKey" = 'storage:global-recovery'
              AND resource."releasedAt" IS NULL
          )
        ))
      )
    LIMIT 1
  `.execute(tx)
  ).rows;
  const [above] = blocking
    ? []
    : await listTreeBlockers(tx, "folder", [root.id]);
  if (above) {
    throw new StorageMutationConflictError(
      above.mutation.status === "recovery_required"
        ? "STORAGE_RECOVERY_REQUIRED"
        : "STORAGE_MUTATION_RECOVERING",
      above.mutation.id,
      above.mutation.kind,
    );
  }
  if (blocking) {
    throw new StorageMutationConflictError(
      blocking.status === "recovery_required"
        ? "STORAGE_RECOVERY_REQUIRED"
        : "STORAGE_MUTATION_RECOVERING",
      blocking.id,
      blocking.kind,
    );
  }
  if (root.deletedAt) return null;
  const rootPath = (await readFolderPaths(tx, [root.id])).get(root.id) ?? "";
  // "folder" sorts after "file", so DESC puts folders first.
  const rows = (
    await sql<StorageSnapshotItem>`
    WITH RECURSIVE tree AS (
      SELECT id, ${rootPath}::text AS path, 0 AS depth FROM "Folder" WHERE id = ${root.id}
      UNION ALL
      SELECT f.id,
        CASE WHEN tree.path = '' THEN f.name ELSE tree.path || '/' || f.name END,
        tree.depth + 1
      FROM "Folder" f JOIN tree ON f."parentId" = tree.id
      WHERE f."deletedAt" IS NULL AND NOT f.locked AND f."ownerUserId" = ${ownerUserId} AND tree.depth < 1000
    ), items AS (
      SELECT 'folder' AS type, f.id, f."parentId", f.name, tree.path,
        NULL::bigint AS "sizeBytes", NULL::text AS "contentChecksum",
        f."storageRevision", NULL::timestamptz AS "clientModifiedAt", f."modifiedAt" AS "updatedAt"
      FROM tree JOIN "Folder" f ON f.id = tree.id WHERE tree.depth > 0
      UNION ALL
      SELECT 'file', f.id, f."folderId", f."originalName",
        CASE WHEN tree.path = '' THEN f."originalName" ELSE tree.path || '/' || f."originalName" END,
        f."sizeBytes", f."contentChecksum", f."storageRevision", f."clientModifiedAt", f."updatedAt"
      FROM "File" f JOIN tree ON f."folderId" = tree.id
      WHERE f."deletedAt" IS NULL
    )
    SELECT * FROM items
    ${after ? sql`WHERE (type < ${after.type}) OR (type = ${after.type} AND id > ${after.id})` : sql``}
    ORDER BY type DESC, id
    LIMIT ${limit + 1}
  `.execute(tx)
  ).rows;
  return { items: rows.slice(0, limit), hasMore: rows.length > limit };
};
