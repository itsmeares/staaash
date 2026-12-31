import { type Db, sql } from "./client";
import { findFileVersions } from "./file-versions";
import { findStoredMediaDerivatives } from "./media-derivatives";

/**
 * A folder change that covers everything inside with one note: the disk moves
 * the folder once, then the paths inside follow in chunks. A chunk takes only
 * files still under the old path, so an interrupted run continues by itself.
 */
export type FolderTreeChange = {
  ownerUserId: string;
  folderId: string;
  sourceKey: string;
  targetKey: string;
  itemCount: number;
  /** The trash state of the members before the change, and after it. */
  from: { trashEntryId: string | null };
  to: { trashEntryId: string | null; deletedAt: string | null };
  /** Deletes everything inside for good. `targetKey` is where it waits for it. */
  deletes?: boolean;
  /** The owner looked at the folder in the new place and said it is this one. */
  accepted?: boolean;
  trashEntry?: {
    id: string;
    ownerUserId: string;
    rootKind: "folder";
    rootEntityId: string;
    deletedAt: string;
    storageRootKey: string;
    layoutVersion: "isolated";
    locked?: boolean;
  };
};

export const folderTreeOf = (intentJson: unknown) =>
  (intentJson as { tree?: FolderTreeChange } | null)?.tree ?? null;

const memberState = ({ from, to }: FolderTreeChange) =>
  from.trashEntryId === to.trashEntryId
    ? sql``
    : sql`, "deletedAt" = ${to.deletedAt}::timestamptz(3), "trashEntryId" = ${to.trashEntryId}`;

/**
 * Marks the next folders inside, in id order after `after`. Their revision
 * tells work planned with an old path that it is out of date, so marking one
 * twice does no harm. The folder itself changes in the last transaction.
 */
const markTreeFolders = async (
  tx: Db,
  tree: FolderTreeChange,
  after: string,
  limit: number,
) => {
  const states = [tree.from.trashEntryId, tree.to.trashEntryId];
  const { rows } = await sql<{ count: number; last: string | null }>`
    WITH RECURSIVE inside AS (
      SELECT id, "trashEntryId" FROM "Folder" WHERE "parentId" = ${tree.folderId}
        AND ("trashEntryId" IS NOT DISTINCT FROM ${states[0]}::text
          OR "trashEntryId" IS NOT DISTINCT FROM ${states[1]}::text)
      UNION
      SELECT child.id, child."trashEntryId" FROM "Folder" child JOIN inside ON child."parentId" = inside.id
      WHERE child."trashEntryId" IS NOT DISTINCT FROM ${states[0]}::text
        OR child."trashEntryId" IS NOT DISTINCT FROM ${states[1]}::text
    ), marked AS (
      UPDATE "Folder" SET "storageRevision" = "storageRevision" + 1${memberState(tree)}
      WHERE id = ANY(ARRAY(
        SELECT id FROM inside
        WHERE id COLLATE "C" > ${after} AND "trashEntryId" IS NOT DISTINCT FROM ${states[0]}::text
        ORDER BY id COLLATE "C" LIMIT ${limit}
      ))
      RETURNING id
    )
    SELECT count(*)::integer AS count, max(id COLLATE "C") AS last FROM marked
  `.execute(tx);
  return rows[0]!;
};

/** Moves the next files under the new path; returns how many it moved. */
const moveTreeFiles = async (tx: Db, tree: FolderTreeChange, limit: number) => {
  if (tree.sourceKey === tree.targetKey) return 0;
  const moved = await sql`
    WITH RECURSIVE inside AS (
      SELECT ${tree.folderId}::text AS id
      UNION
      SELECT child.id FROM "Folder" child JOIN inside ON child."parentId" = inside.id
    )
    UPDATE "File" SET
      "storageKey" = ${tree.targetKey} || substr("storageKey", char_length(${tree.sourceKey}::text) + 1),
      "storageRevision" = "storageRevision" + 1${memberState(tree)}
    WHERE id = ANY(ARRAY(
      SELECT id FROM "File"
      WHERE "folderId" = ANY(ARRAY(SELECT id FROM inside))
        AND starts_with("storageKey", ${`${tree.sourceKey}/`})
      LIMIT ${limit}
    ))
  `.execute(tx);
  return Number(moved.numAffectedRows ?? 0);
};

/** Where a chunked run is. A new run starts over and finds what is left. */
export type FolderTreeProgress = { foldersAfter: string | null };

/** Applies the next `limit` rows inside; 0 when everything inside is done. */
export const applyFolderTreeRows = async (
  tx: Db,
  tree: FolderTreeChange,
  progress: FolderTreeProgress,
  limit: number,
) => {
  let applied = 0;
  if (tree.trashEntry) {
    const entry = await tx
      .insertInto("TrashEntry")
      .values({
        ...tree.trashEntry,
        deletedAt: new Date(tree.trashEntry.deletedAt),
      })
      .onConflict((conflict) => conflict.column("id").doNothing())
      .executeTakeFirst();
    applied += Number(entry.numInsertedOrUpdatedRows ?? 0);
  }
  if (progress.foldersAfter !== null) {
    const { count, last } = await markTreeFolders(
      tx,
      tree,
      progress.foldersAfter,
      limit,
    );
    progress.foldersAfter = count === limit ? last : null;
    applied += count;
    if (applied > 0) return applied;
  }
  return moveTreeFiles(tx, tree, limit);
};

/**
 * The next files of a folder that is deleted for good, with the previews and
 * older versions kept for them outside the folder.
 */
export const findTreeFilesToDelete = async (
  client: Db,
  { from }: FolderTreeChange,
  limit: number,
) => {
  const files = await client
    .selectFrom("File")
    .select("id")
    .where("trashEntryId", "=", from.trashEntryId)
    .limit(limit)
    .execute();
  const fileIds = files.map(({ id }) => id);
  const kept = await Promise.all([
    findStoredMediaDerivatives(fileIds),
    findFileVersions(fileIds),
  ]);
  return { fileIds, keptKeys: kept.flat().map((item) => item.storageKey) };
};

export const deleteTreeFiles = async (tx: Db, fileIds: string[]) => {
  // First, since the foreign key refuses to orphan them. Previews go along.
  await tx.deleteFrom("FileVersion").where("fileId", "in", fileIds).execute();
  const deleted = await tx
    .deleteFrom("File")
    .where("id", "in", fileIds)
    .executeTakeFirst();
  return Number(deleted.numDeletedRows);
};

/** Deletes the next folders that hold no other folder; not the top one. */
export const deleteTreeFolders = async (
  tx: Db,
  { folderId, from }: FolderTreeChange,
  limit: number,
) => {
  const deleted = await sql`
    DELETE FROM "Folder" WHERE id = ANY(ARRAY(
      SELECT folder.id FROM "Folder" folder
      WHERE folder."trashEntryId" = ${from.trashEntryId} AND folder.id <> ${folderId}
        AND NOT EXISTS (
          SELECT 1 FROM "Folder" child
          WHERE child."parentId" = folder.id AND child."trashEntryId" = folder."trashEntryId"
        )
      LIMIT ${limit}
    ))
  `.execute(tx);
  return Number(deleted.numAffectedRows ?? 0);
};

export type TreeBlocker = {
  entityId: string;
  mutation: { id: string; kind: string; status: string };
};

/** Folder changes that hold everything inside, for a query that joins them. */
export const activeFolderTrees = sql`
  SELECT mutation.id, mutation.kind, mutation.status, mutation."ownerUserId",
    mutation."intentJson"->'tree'->>'folderId' AS "folderId"
  FROM "StorageMutation" mutation
  WHERE mutation.kind IN ('folder_rename', 'folder_move', 'folder_trash', 'folder_restore', 'folder_purge')
    AND mutation.status IN ('prepared', 'running', 'retrying', 'metadata_committed', 'finalizing', 'recovery_required')
    AND mutation."intentJson" ? 'tree'`;

/** The files or folders inside a folder that is being changed. */
export const listTreeBlockers = async (
  client: Db,
  entityType: string,
  entityIds: string[],
): Promise<TreeBlocker[]> => {
  if (entityType !== "file" && entityType !== "folder") return [];
  const { rows } = await sql<{
    entityId: string;
    id: string;
    kind: string;
    status: string;
  }>`
    WITH RECURSIVE active AS (${activeFolderTrees}), up AS (
      SELECT item.id AS "entityId", ${entityType === "file" ? sql`item."folderId"` : sql`item.id`} AS "folderId"
      FROM ${entityType === "file" ? sql`"File"` : sql`"Folder"`} item
      WHERE item.id = ANY(${entityIds}::text[]) AND EXISTS (SELECT 1 FROM active)
      UNION
      SELECT up."entityId", folder."parentId" FROM up
      JOIN "Folder" folder ON folder.id = up."folderId" WHERE folder."parentId" IS NOT NULL
    )
    SELECT DISTINCT ON (up."entityId") up."entityId", active.id, active.kind, active.status
    FROM up JOIN active ON active."folderId" = up."folderId"
  `.execute(client);
  return rows.map(({ entityId, ...mutation }) => ({ entityId, mutation }));
};

/** How many items are inside, the bytes of the longest path, and lost files. */
export const measureTree = async (
  client: Db,
  folderId: string,
  sourceKey: string,
  trashEntryId: string | null,
) => {
  const { rows } = await sql<{
    items: number;
    longest: number;
    elsewhere: boolean;
  }>`
    WITH RECURSIVE inside AS (
      SELECT id, 0 AS bytes FROM "Folder" WHERE id = ${folderId}
      UNION ALL
      SELECT child.id, inside.bytes + 1 + octet_length(child.name) FROM "Folder" child
      JOIN inside ON child."parentId" = inside.id
      WHERE child."trashEntryId" IS NOT DISTINCT FROM ${trashEntryId}::text AND inside.bytes < 10000
    ), files AS (
      SELECT count(*) AS items, max(octet_length("storageKey")) - octet_length(${sourceKey}::text) AS bytes,
        bool_or(NOT starts_with("storageKey", ${`${sourceKey}/`})) AS elsewhere
      FROM "File" WHERE "folderId" = ANY(ARRAY(SELECT id FROM inside))
        AND "trashEntryId" IS NOT DISTINCT FROM ${trashEntryId}::text
    )
    SELECT ((SELECT count(*) FROM inside) + files.items)::integer AS items,
      GREATEST((SELECT max(bytes) FROM inside), files.bytes)::integer AS longest,
      COALESCE(files.elsewhere, false) AS elsewhere
    FROM files
  `.execute(client);
  return rows[0]!;
};
