import { type Db, sql } from "./client";

export const readFolderAncestorIds = (
  client: Db,
  ownerUserId: string,
  folderIds: string[],
) =>
  sql<{ id: string }>`
  WITH RECURSIVE ancestors AS (
    SELECT id, "parentId" FROM "Folder"
    WHERE id = ANY(${folderIds}::text[]) AND "ownerUserId" = ${ownerUserId}
    UNION
    SELECT parent.id, parent."parentId" FROM "Folder" parent
    JOIN ancestors child ON parent.id = child."parentId"
    WHERE parent."ownerUserId" = ${ownerUserId}
  ) SELECT id FROM ancestors
`
    .execute(client)
    .then((result) => result.rows);

export const readFolderSubtreeIds = (
  client: Db,
  ownerUserId: string,
  folderId: string | string[],
  { includeDeleted = false, includeDeletedRoots = false } = {},
) =>
  sql<{ id: string }>`
  WITH RECURSIVE subtree AS (
    SELECT id FROM "Folder"
    WHERE id = ANY(${typeof folderId === "string" ? [folderId] : folderId}::text[]) AND "ownerUserId" = ${ownerUserId}
      ${includeDeleted || includeDeletedRoots ? sql`` : sql`AND "deletedAt" IS NULL`}
    UNION
    SELECT child.id FROM "Folder" child
    JOIN subtree parent ON child."parentId" = parent.id
    WHERE child."ownerUserId" = ${ownerUserId}
      ${includeDeleted ? sql`` : sql`AND child."deletedAt" IS NULL`}
  ) SELECT id FROM subtree
`
    .execute(client)
    .then((result) => result.rows);
