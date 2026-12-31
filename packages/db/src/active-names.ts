import { sql } from "kysely";

import type { Db } from "./client";

/** Whether a file or folder in this folder holds the name already. */
export const nameTakenInFolder = async (
  client: Db,
  {
    ownerUserId,
    folderId,
    name,
    ignoresCase,
    exceptId,
  }: {
    ownerUserId: string;
    folderId: string;
    name: string;
    /** Whether the disk keeps `Foo` and `foo` in one place. */
    ignoresCase: boolean;
    exceptId?: string;
  },
) => {
  const isTaken = (column: "originalName" | "name") =>
    ignoresCase
      ? sql<boolean>`lower(upper(${sql.ref(column)})) = lower(upper(${name}))`
      : sql<boolean>`${sql.ref(column)} = ${name}`;
  let files = client
    .selectFrom("File")
    .select("id")
    .where("ownerUserId", "=", ownerUserId)
    .where("folderId", "=", folderId)
    .where(isTaken("originalName"))
    .where("deletedAt", "is", null);
  let folders = client
    .selectFrom("Folder")
    .select("id")
    .where("ownerUserId", "=", ownerUserId)
    .where("parentId", "=", folderId)
    .where(isTaken("name"))
    .where("deletedAt", "is", null);
  if (exceptId) {
    files = files.where("id", "!=", exceptId);
    folders = folders.where("id", "!=", exceptId);
  }
  const taken = await Promise.all([
    files.limit(1).executeTakeFirst(),
    folders.limit(1).executeTakeFirst(),
  ]);
  return taken.some(Boolean);
};

/** Every name in use in a folder, to pick a free one such as "name (1)". */
export const namesInFolder = async (client: Db, folderId: string) => {
  const [files, folders] = await Promise.all([
    client
      .selectFrom("File")
      .select("originalName as name")
      .where("folderId", "=", folderId)
      .where("deletedAt", "is", null)
      .execute(),
    client
      .selectFrom("Folder")
      .select("name")
      .where("parentId", "=", folderId)
      .where("deletedAt", "is", null)
      .execute(),
  ]);
  return [...files, ...folders].map(({ name }) => name);
};
