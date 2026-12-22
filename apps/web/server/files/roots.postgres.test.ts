import { randomUUID } from "node:crypto";
import { expect, it } from "vite-plus/test";
import { getDb } from "@staaash/db/client";
import { createFilesRepository } from "./repository";
import { countRows } from "../count-rows.test-helper";

it("creates one root, reuses it, and keeps another account separate", async () => {
  const db = getDb();
  const users = await Promise.all(
    [0, 1].map(() =>
      db
        .insertInto("User")
        .values({
          email: `${randomUUID()}@root.test`,
          storageId: randomUUID(),
          passwordHash: "test-only",
        })
        .returningAll()
        .executeTakeFirstOrThrow(),
    ),
  );
  const repo = createFilesRepository();
  const root = await repo.ensureFilesRoot(users[0].id);
  expect(root).toMatchObject({
    name: "Files",
    isFilesRoot: true,
    ownerUserId: users[0].id,
  });
  expect((await repo.ensureFilesRoot(users[0].id)).id).toBe(root.id);
  expect((await repo.ensureFilesRoot(users[1].id)).id).not.toBe(root.id);
  expect(
    await countRows(
      db
        .selectFrom("Folder")
        .where("ownerUserId", "=", users[0].id)
        .where("isFilesRoot", "=", true),
    ),
  ).toBe(1);
});

it("keeps every legacy branch when duplicate roots are consolidated", async () => {
  const db = getDb();
  const user = await db
    .insertInto("User")
    .values({
      email: `${randomUUID()}@root.test`,
      storageId: randomUUID(),
      passwordHash: "test-only",
    })
    .returningAll()
    .executeTakeFirstOrThrow();
  const canonical = await db
    .insertInto("Folder")
    .values({
      ownerUserId: user.id,
      name: "Files",
      isFilesRoot: true,
      createdAt: new Date("2026-01-01"),
    })
    .returningAll()
    .executeTakeFirstOrThrow();
  const duplicate = await db
    .insertInto("Folder")
    .values({
      ownerUserId: user.id,
      name: "Old",
      isFilesRoot: true,
      createdAt: new Date("2026-02-01"),
    })
    .returningAll()
    .executeTakeFirstOrThrow();
  const child = await db
    .insertInto("Folder")
    .values({ ownerUserId: user.id, name: "Child", parentId: duplicate.id })
    .returningAll()
    .executeTakeFirstOrThrow();
  expect((await createFilesRepository().ensureFilesRoot(user.id)).id).toBe(
    canonical.id,
  );
  expect(
    await db
      .selectFrom("Folder")
      .selectAll()
      .where("id", "=", duplicate.id)
      .executeTakeFirstOrThrow(),
  ).toMatchObject({ isFilesRoot: false, parentId: canonical.id });
  expect(
    await db
      .selectFrom("Folder")
      .selectAll()
      .where("id", "=", child.id)
      .executeTakeFirstOrThrow(),
  ).toMatchObject({ parentId: duplicate.id });
});
