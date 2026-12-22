import { getRetrievalPage } from "./page";
import { randomUUID } from "node:crypto";
import { expect, it } from "vite-plus/test";
import { getDb } from "@staaash/db/client";
import { createRetrievalService } from "./service";

it("keeps what was last done with each item, trashed items included", async () => {
  const db = getDb();
  const owner = await db
    .insertInto("User")
    .values({
      email: `${randomUUID()}@recent.test`,
      storageId: randomUUID(),
      passwordHash: "test-only",
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  const preferences = await db
    .insertInto("UserPreference")
    .values({ userId: owner.id })
    .returningAll()
    .executeTakeFirstOrThrow();
  const root = await db
    .insertInto("Folder")
    .values({ ownerUserId: owner.id, name: "Files", isFilesRoot: true })
    .returningAll()
    .executeTakeFirstOrThrow();
  const folder = await db
    .insertInto("Folder")
    .values({ ownerUserId: owner.id, parentId: root.id, name: "Photos" })
    .returningAll()
    .executeTakeFirstOrThrow();
  const createFile = (name: string) =>
    db
      .insertInto("File")
      .values({
        ownerUserId: owner.id,
        folderId: folder.id,
        originalName: name,
        storageKey: `files/${owner.id}/${name}`,
        mimeType: "image/jpeg",
        sizeBytes: 128,
      })
      .returningAll()
      .executeTakeFirstOrThrow();
  const kept = await createFile("kept.jpg");
  const trashed = await createFile("trashed.jpg");
  // A row from before actions were kept.
  const old = await createFile("old.jpg");
  await db
    .insertInto("RecentFile")
    .values({
      userId: owner.id,
      fileId: old.id,
      lastInteractedAt: new Date("2026-01-01T00:00:00Z"),
    })
    .execute();

  let clock = new Date("2026-02-01T10:00:00Z");
  const service = createRetrievalService({ now: () => clock });
  const actor = { actorUserId: owner.id, actorRole: "member" as const };
  await service.recordFileAccess({
    ...actor,
    fileId: kept.id,
    action: "uploaded",
  });
  clock = new Date("2026-02-01T11:00:00Z");
  await service.recordFileAccess({
    ...actor,
    fileId: kept.id,
    action: "renamed",
  });
  await service.recordFolderAccess({
    ...actor,
    folderId: folder.id,
    action: "created",
  });
  clock = new Date("2026-02-01T12:00:00Z");
  await service.recordFileAccess({
    ...actor,
    fileId: trashed.id,
    action: "trashed",
  });
  await db
    .updateTable("File")
    .set({ deletedAt: clock })
    .where("id", "=", trashed.id)
    .returning("id")
    .executeTakeFirstOrThrow();

  const recent = (await getRetrievalPage(actor.actorUserId, "recent")).items;
  expect(
    recent.map((item) => [item.name, item.lastAction, item.deletedAt !== null]),
  ).toEqual([
    ["trashed.jpg", "trashed", true],
    ["Photos", "created", false],
    ["kept.jpg", "renamed", false],
    ["old.jpg", null, false],
  ]);
  expect(preferences.showPinsInSidebar).toBe(false);
});

it("records an upload group in one write, without Locked or missing files", async () => {
  const db = getDb();
  const owner = await db
    .insertInto("User")
    .values({
      email: `${randomUUID()}@recent.test`,
      storageId: randomUUID(),
      passwordHash: "test-only",
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  await db.insertInto("UserPreference").values({ userId: owner.id }).execute();
  const root = await db
    .insertInto("Folder")
    .values({ ownerUserId: owner.id, name: "Files", isFilesRoot: true })
    .returningAll()
    .executeTakeFirstOrThrow();
  const locked = await db
    .insertInto("Folder")
    .values({
      ownerUserId: owner.id,
      parentId: root.id,
      name: "Locked",
      isLockedRoot: true,
      locked: true,
    })
    .returningAll()
    .executeTakeFirstOrThrow();
  const createFile = (name: string, folderId: string) =>
    db
      .insertInto("File")
      .values({
        ownerUserId: owner.id,
        folderId,
        originalName: name,
        storageKey: `files/${owner.id}/${name}`,
        mimeType: "text/plain",
        sizeBytes: 1,
      })
      .returningAll()
      .executeTakeFirstOrThrow();
  const fresh = await createFile("fresh.txt", root.id);
  const replaced = await createFile("replaced.txt", root.id);
  const hidden = await createFile("hidden.txt", locked.id);
  await db
    .insertInto("RecentFile")
    .values({
      userId: owner.id,
      fileId: replaced.id,
      lastInteractedAt: new Date("2026-01-01T00:00:00Z"),
      lastAction: "opened",
    })
    .execute();

  const clock = new Date("2026-02-01T10:00:00Z");
  await createRetrievalService({ now: () => clock }).recordFilesAccess({
    actorUserId: owner.id,
    actorRole: "member",
    // A file purged since its upload no longer exists.
    fileIds: [fresh.id, replaced.id, hidden.id, randomUUID()],
    action: "uploaded",
  });

  const rows = await db
    .selectFrom("RecentFile")
    .select(["fileId", "lastAction", "lastInteractedAt"])
    .where("userId", "=", owner.id)
    .orderBy("fileId")
    .execute();
  expect(rows).toEqual(
    [fresh.id, replaced.id].sort().map((fileId) => ({
      fileId,
      lastAction: "uploaded",
      lastInteractedAt: clock,
    })),
  );
});
