import { getRetrievalPage } from "./page";
import { randomUUID } from "node:crypto";
import { expect, it } from "vite-plus/test";
import { getDb } from "@staaash/db/client";

it("returns only the owner's active favorites with paths, order and pins intact", async () => {
  const db = getDb();
  const createOwner = () =>
    db
      .insertInto("User")
      .values({
        email: `${randomUUID()}@favorites.test`,
        storageId: randomUUID(),
        passwordHash: "test-only",
      })
      .returningAll()
      .executeTakeFirstOrThrow();
  const owner = await createOwner();
  const other = await createOwner();
  const root = await db
    .insertInto("Folder")
    .values({ ownerUserId: owner.id, name: "Files", isFilesRoot: true })
    .returningAll()
    .executeTakeFirstOrThrow();
  const folder = await db
    .insertInto("Folder")
    .values({ ownerUserId: owner.id, parentId: root.id, name: "Projects" })
    .returningAll()
    .executeTakeFirstOrThrow();
  const createFile = (name: string, ownerUserId = owner.id) =>
    db
      .insertInto("File")
      .values({
        ownerUserId,
        folderId: ownerUserId === owner.id ? folder.id : null,
        originalName: name,
        storageKey: `files/${ownerUserId}/${name}`,
        mimeType: "text/plain",
        sizeBytes: 128,
      })
      .returningAll()
      .executeTakeFirstOrThrow();
  const selected = await createFile("selected.txt");
  const missing = await createFile("missing.txt");
  const deleted = await createFile("deleted.txt");
  const foreign = await createFile("private.txt", other.id);
  await createFile("unrelated.txt");
  await db
    .updateTable("File")
    .set({ storageStatus: "missing" })
    .where("id", "=", missing.id)
    .returning("id")
    .executeTakeFirstOrThrow();
  await db
    .updateTable("File")
    .set({ deletedAt: new Date() })
    .where("id", "=", deleted.id)
    .returning("id")
    .executeTakeFirstOrThrow();
  const pinnedAt = new Date("2026-01-03T00:00:00Z");
  const earlier = new Date("2026-01-01T00:00:00Z");
  await db
    .insertInto("FavoriteFile")
    .values(
      [selected, missing, deleted, foreign].map((file) => ({
        userId: owner.id,
        fileId: file.id,
        createdAt: earlier,
        quickAccessPinnedAt: file.id === selected.id ? pinnedAt : null,
      })),
    )
    .execute();
  await db
    .insertInto("FavoriteFolder")
    .values(
      [root, folder].map((item) => ({
        userId: owner.id,
        folderId: item.id,
        createdAt: pinnedAt,
      })),
    )
    .execute();
  const favorites = (await getRetrievalPage(owner.id, "favorites")).items;
  expect(
    favorites.map((item) => [
      item.id,
      item.pathLabel,
      item.isFavorite,
      item.quickAccessPinnedAt,
    ]),
  ).toEqual([
    [folder.id, "Files / Projects", true, null],
    [selected.id, "Files / Projects / selected.txt", true, pinnedAt],
    [missing.id, "Files / Projects / missing.txt", true, null],
  ]);
  await db.deleteFrom("FavoriteFile").where("userId", "=", owner.id).execute();
  await db
    .deleteFrom("FavoriteFolder")
    .where("userId", "=", owner.id)
    .execute();
  expect((await getRetrievalPage(owner.id, "favorites")).items).toEqual([]);
});
