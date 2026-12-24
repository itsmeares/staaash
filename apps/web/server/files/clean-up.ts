import { getDb, sql } from "@staaash/db/client";

import { hydrateRetrievalPage } from "@/server/retrieval/page";
import { storageReadPredicate } from "@/server/storage-read-guard";
import { orderCopies } from "@/src/workspace/clean-up/copy-order";
import { toRecentClientItem } from "@/src/workspace/recent/recent-helpers";

// shortcut: only the first 5,000 copies, from the files that take the most. The
// next ones show after those are cleaned up. Load in pages if that is too slow
// a way through a drive with more.
const MAX_COPIES = 5000;

type CopyRow = {
  id: string;
  checksum: string;
  sizeBytes: bigint;
  /** "Keep all" was chosen, and no copy is new or changed since. */
  kept: boolean;
  createdAt: Date;
  storageRevision: number;
  versions: number;
  shared: "link" | "folder" | null;
  /** There are more to review than fit. */
  more: boolean;
};

/** Files with the same content, one row per copy, the biggest win first. */
const listCopies = async (userId: string) =>
  (
    await sql<CopyRow>`
    WITH RECURSIVE live AS MATERIALIZED (
      SELECT f.id, f."contentChecksum" AS checksum, f."sizeBytes" AS size,
        f."keptChecksum" IS NOT DISTINCT FROM f."contentChecksum" AS kept
      FROM "File" f JOIN "Folder" parent ON parent.id = f."folderId"
      WHERE f."ownerUserId" = ${userId} AND f."deletedAt" IS NULL AND f."storageStatus" = 'available'
        AND f."sizeBytes" > 0 AND f."contentChecksum" IS NOT NULL AND NOT parent.locked
    ), groups AS (
      SELECT checksum, size, bool_and(kept) AS kept, array_agg(id) AS ids,
        size * (count(*) - 1) AS frees,
        sum(count(*)) OVER (PARTITION BY bool_and(kept) ORDER BY size * (count(*) - 1) DESC, checksum) - count(*) AS copies_before
      FROM live
      -- Sizes are quick to compare, and most files are the only one of theirs.
      WHERE size IN (SELECT size FROM live GROUP BY size HAVING count(*) > 1)
        AND ${storageReadPredicate(userId, sql`live.id`, sql`'file'`)}
      GROUP BY checksum, size HAVING count(*) > 1
    ), links AS (
      -- A link that only takes uploads shows nobody the files.
      SELECT "fileId", "folderId" FROM "ShareLink"
      WHERE "createdByUserId" = ${userId} AND "revokedAt" IS NULL AND "expiresAt" > now() AND access <> 'upload'
    ), shared_folders AS (
      SELECT "folderId" AS id FROM links WHERE "folderId" IS NOT NULL
      UNION
      SELECT child.id FROM "Folder" child JOIN shared_folders ON child."parentId" = shared_folders.id
    )
    SELECT f.id, groups.checksum, groups.size AS "sizeBytes", groups.kept, f."createdAt", f."storageRevision",
      (SELECT count(*)::int FROM "FileVersion" version WHERE version."fileId" = f.id) AS versions,
      CASE WHEN f.id IN (SELECT "fileId" FROM links) THEN 'link'
        WHEN f."folderId" IN (SELECT id FROM shared_folders) THEN 'folder' END AS shared,
      EXISTS (SELECT 1 FROM groups WHERE NOT kept AND copies_before >= ${MAX_COPIES}) AS more
    FROM groups JOIN "File" f ON f.id = ANY(groups.ids)
    WHERE groups.copies_before < ${MAX_COPIES}
    ORDER BY groups.frees DESC, groups.checksum, f."createdAt", f.id`.execute(
      getDb(),
    )
  ).rows;

type Item = Awaited<ReturnType<typeof hydrateRetrievalPage>>["items"][number];

const toCopy = (row: CopyRow, item: Item) => ({
  ...toRecentClientItem(item),
  at: row.createdAt.toISOString(),
  modifiedAt: item.modifiedAt.toISOString(),
  shared: row.shared,
  isPinned: Boolean(item.quickAccessPinnedAt),
  versions: row.versions,
});
type Copy = ReturnType<typeof toCopy>;

/**
 * Files that are in the drive more than once, byte for byte. The copy to keep
 * comes first.
 */
export async function getDuplicates(userId: string) {
  const rows = await listCopies(userId);
  const items = new Map<string, Item>();
  for (let offset = 0; offset < rows.length; offset += 1000) {
    const page = await hydrateRetrievalPage(userId, {
      items: rows
        .slice(offset, offset + 1000)
        .map(({ id }) => ({ id, kind: "file" as const })),
      total: rows.length,
    });
    for (const item of page.items) items.set(item.id, item);
  }
  const groups = new Map<
    string,
    { checksum: string; sizeBytes: number; kept: boolean; items: Copy[] }
  >();
  for (const row of rows) {
    const item = items.get(row.id);
    // Replaced or moved since the copies were compared.
    if (item?.kind !== "file" || item.storageRevision !== row.storageRevision)
      continue;
    const { checksum, kept } = row;
    const group = groups.get(checksum) ?? {
      checksum,
      sizeBytes: Number(row.sizeBytes),
      kept,
      items: [],
    };
    group.items.push(toCopy(row, item));
    groups.set(checksum, group);
  }
  return {
    groups: [...groups.values()]
      .filter((group) => group.items.length > 1)
      .map((group) => ({ ...group, items: orderCopies(group.items) })),
    /** There are more to review than this holds. */
    more: rows[0]?.more ?? false,
  };
}

/** Leaves these copies out of the duplicates, or puts them back. */
export async function keepAllCopies(
  userId: string,
  ids: string[],
  keep: boolean,
) {
  await getDb()
    .updateTable("File")
    .set((eb) => ({ keptChecksum: keep ? eb.ref("contentChecksum") : null }))
    .where("ownerUserId", "=", userId)
    .where(sql<boolean>`id = ANY(${ids})`)
    .execute();
}
