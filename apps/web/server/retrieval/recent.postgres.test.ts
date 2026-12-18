import { getRetrievalPage } from "./page";
import { randomUUID } from "node:crypto";
import { expect, it } from "vite-plus/test";
import { getPrisma } from "@staaash/db/client";
import { createRetrievalService } from "./service";

it("keeps what was last done with each item, trashed items included", async () => {
  const db = getPrisma();
  const owner = await db.user.create({
    data: {
      email: `${randomUUID()}@recent.test`,
      storageId: randomUUID(),
      passwordHash: "test-only",
      preferences: { create: {} },
    },
    include: { preferences: true },
  });
  const root = await db.folder.create({
    data: { ownerUserId: owner.id, name: "Files", isFilesRoot: true },
  });
  const folder = await db.folder.create({
    data: { ownerUserId: owner.id, parentId: root.id, name: "Photos" },
  });
  const createFile = (name: string) =>
    db.file.create({
      data: {
        ownerUserId: owner.id,
        folderId: folder.id,
        originalName: name,
        storageKey: `files/${owner.id}/${name}`,
        mimeType: "image/jpeg",
        sizeBytes: 128,
      },
    });
  const kept = await createFile("kept.jpg");
  const trashed = await createFile("trashed.jpg");
  // A row from before actions were kept.
  const old = await createFile("old.jpg");
  await db.recentFile.create({
    data: {
      userId: owner.id,
      fileId: old.id,
      lastInteractedAt: new Date("2026-01-01T00:00:00Z"),
    },
  });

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
  await db.file.update({
    where: { id: trashed.id },
    data: { deletedAt: clock },
  });

  const recent = (await getRetrievalPage(actor.actorUserId, "recent")).items;
  expect(
    recent.map((item) => [item.name, item.lastAction, item.deletedAt !== null]),
  ).toEqual([
    ["trashed.jpg", "trashed", true],
    ["Photos", "created", false],
    ["kept.jpg", "renamed", false],
    ["old.jpg", null, false],
  ]);
  expect(owner.preferences?.showPinsInSidebar).toBe(false);
});

it("records an upload group in one write, without Locked or missing files", async () => {
  const db = getPrisma();
  const owner = await db.user.create({
    data: {
      email: `${randomUUID()}@recent.test`,
      storageId: randomUUID(),
      passwordHash: "test-only",
      preferences: { create: {} },
    },
  });
  const root = await db.folder.create({
    data: { ownerUserId: owner.id, name: "Files", isFilesRoot: true },
  });
  const locked = await db.folder.create({
    data: {
      ownerUserId: owner.id,
      parentId: root.id,
      name: "Locked",
      isLockedRoot: true,
      locked: true,
    },
  });
  const createFile = (name: string, folderId: string) =>
    db.file.create({
      data: {
        ownerUserId: owner.id,
        folderId,
        originalName: name,
        storageKey: `files/${owner.id}/${name}`,
        mimeType: "text/plain",
        sizeBytes: 1,
      },
    });
  const fresh = await createFile("fresh.txt", root.id);
  const replaced = await createFile("replaced.txt", root.id);
  const hidden = await createFile("hidden.txt", locked.id);
  await db.recentFile.create({
    data: {
      userId: owner.id,
      fileId: replaced.id,
      lastInteractedAt: new Date("2026-01-01T00:00:00Z"),
      lastAction: "opened",
    },
  });

  const clock = new Date("2026-02-01T10:00:00Z");
  await createRetrievalService({ now: () => clock }).recordFilesAccess({
    actorUserId: owner.id,
    actorRole: "member",
    // A file purged since its upload no longer exists.
    fileIds: [fresh.id, replaced.id, hidden.id, randomUUID()],
    action: "uploaded",
  });

  const rows = await db.recentFile.findMany({
    where: { userId: owner.id },
    select: { fileId: true, lastAction: true, lastInteractedAt: true },
    orderBy: { fileId: "asc" },
  });
  expect(rows).toEqual(
    [fresh.id, replaced.id].sort().map((fileId) => ({
      fileId,
      lastAction: "uploaded",
      lastInteractedAt: clock,
    })),
  );
});
