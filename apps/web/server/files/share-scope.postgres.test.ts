import { randomUUID } from "node:crypto";
import { expect, it } from "vite-plus/test";
import { getDb } from "@staaash/db/client";
import { readFolderSubtreeIds } from "@staaash/db/folder-tree";
import { createFilesRepository } from "./repository";

it("scopes ancestry and archives to the owner, stops cycles, and excludes deleted branches", async () => {
  const db = getDb();
  const repo = createFilesRepository();
  const owner = await db
    .insertInto("User")
    .values({
      email: `${randomUUID()}@share.test`,
      storageId: randomUUID(),
      passwordHash: "test-only",
    })
    .returningAll()
    .executeTakeFirstOrThrow();
  const other = await db
    .insertInto("User")
    .values({
      email: `${randomUUID()}@share.test`,
      storageId: randomUUID(),
      passwordHash: "test-only",
    })
    .returningAll()
    .executeTakeFirstOrThrow();
  const folder = (
    name: string,
    parentId: string | null = null,
    overrides = {},
  ) =>
    db
      .insertInto("Folder")
      .values({ ownerUserId: owner.id, name, parentId, ...overrides })
      .returningAll()
      .executeTakeFirstOrThrow();
  const root = await folder("Files", null, { isFilesRoot: true });
  const shared = await folder("Shared", root.id);
  const child = await folder("Child", shared.id);
  const empty = await folder("Empty", child.id);
  const deleted = await folder("Deleted", shared.id, { deletedAt: new Date() });
  const hidden = await folder("Hidden", deleted.id);
  const unrelated = await folder("Private", root.id);
  const foreign = await folder("Foreign", shared.id, { ownerUserId: other.id });
  expect(
    new Set(
      (await repo.listFolderAncestors(owner.id, [empty.id])).map(
        ({ id }) => id,
      ),
    ),
  ).toEqual(new Set([root.id, shared.id, child.id, empty.id]));
  expect(await repo.listFolderAncestors(other.id, [child.id])).toEqual([]);
  expect(
    (await repo.listFolderAncestors(owner.id, [hidden.id])).some(
      ({ deletedAt }) => deletedAt,
    ),
  ).toBe(true);
  const subtree = await repo.listFolderSubtree(owner.id, shared.id);
  expect(new Set(subtree.map(({ id }) => id))).toEqual(
    new Set([shared.id, child.id, empty.id]),
  );
  expect(
    subtree.some(({ id }) =>
      [deleted.id, hidden.id, unrelated.id, foreign.id].includes(id),
    ),
  ).toBe(false);
  expect(
    new Set(
      (
        await repo.listFolderSubtree(owner.id, shared.id, {
          includeDeleted: true,
        })
      ).map(({ id }) => id),
    ),
  ).toEqual(new Set([shared.id, child.id, empty.id, deleted.id, hidden.id]));
  expect(
    new Set(
      (
        await readFolderSubtreeIds(
          getDb(),
          owner.id,
          [shared.id, deleted.id, foreign.id],
          {
            includeDeletedRoots: true,
          },
        )
      ).map(({ id }) => id),
    ),
  ).toEqual(new Set([shared.id, child.id, empty.id, deleted.id, hidden.id]));
  const file = (name: string, folderId: string, overrides = {}) =>
    db
      .insertInto("File")
      .values({
        ownerUserId: owner.id,
        folderId,
        originalName: name,
        storageKey: randomUUID(),
        mimeType: "text/plain",
        sizeBytes: 1,
        ...overrides,
      })
      .returningAll()
      .executeTakeFirstOrThrow();
  const a = await file("a.txt", child.id);
  const b = await file("b.txt", child.id, { storageStatus: "missing" });
  const trashed = await file("deleted.txt", child.id, {
    deletedAt: new Date(),
  });
  await file("private.txt", unrelated.id);
  await file("foreign.txt", child.id, { ownerUserId: other.id });
  await file("hidden.txt", hidden.id);
  expect(
    (
      await repo.listFilesInFolders(
        owner.id,
        subtree.map(({ id }) => id),
      )
    ).map(({ id }) => id),
  ).toEqual([a.id, b.id]);
  expect(
    new Set(
      (
        await repo.listFilesInFolders(owner.id, [child.id], {
          includeDeleted: true,
        })
      ).map(({ id }) => id),
    ),
  ).toEqual(new Set([a.id, b.id, trashed.id]));
  expect(
    (
      await repo.listChildFiles(owner.id, child.id, { includeMissing: true })
    ).map(({ id }) => id),
  ).toEqual([a.id, b.id]);
  await db
    .updateTable("Folder")
    .set({ parentId: child.id })
    .where("id", "=", shared.id)
    .returning("id")
    .executeTakeFirstOrThrow();
  expect(
    new Set(
      (await repo.listFolderAncestors(owner.id, [child.id])).map(
        ({ id }) => id,
      ),
    ),
  ).toEqual(new Set([shared.id, child.id]));
  expect(
    new Set(
      (await repo.listFolderSubtree(owner.id, shared.id)).map(({ id }) => id),
    ),
  ).toEqual(new Set([shared.id, child.id, empty.id]));
});
