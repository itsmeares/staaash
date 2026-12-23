import { randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";

import { getDb } from "@staaash/db/client";
import { beforeAll, expect, it } from "vite-plus/test";

import { getStoragePath } from "../storage";
import { createFilesService } from "./service";

const db = getDb();
const service = createFilesService();

beforeAll(async () => {
  await db
    .insertInto("Instance")
    .values({
      id: "singleton",
      name: "Test drive",
      authSecret: "test-only",
      storageProtocolVersion: 2,
    })
    .onConflict((conflict) =>
      conflict.column("id").doUpdateSet({ storageProtocolVersion: 2 }),
    )
    .execute();
});

const drive = async (storageLimitBytes: bigint | null = null) => {
  const id = randomUUID();
  await db
    .insertInto("User")
    .values({
      id,
      email: `${id}@copy.test`,
      storageId: id,
      passwordHash: "test-only",
      storageLimitBytes,
    })
    .execute();
  const root = await db
    .insertInto("Folder")
    .values({ ownerUserId: id, name: "Files", isFilesRoot: true })
    .returningAll()
    .executeTakeFirstOrThrow();
  await mkdir(getStoragePath(`files/${id}`), { recursive: true });
  const actor = { actorUserId: id, actorRole: "member" as const };
  const upload = async (
    folderId: string,
    name: string,
    text: string,
    clientModifiedAt?: Date,
  ) => {
    const { uploadedFiles } = await service.uploadFiles({
      ...actor,
      folderId,
      items: [
        {
          clientKey: randomUUID(),
          originalName: name,
          conflictStrategy: "fail",
          clientModifiedAt,
          file: new File([text], name, { type: "text/plain" }),
        },
      ],
    });
    return uploadedFiles[0]!;
  };
  const folder = async (parentId: string, name: string) =>
    (await service.createFolder({ ...actor, parentId, name })).folder;
  return { id, rootId: root.id, actor, upload, folder };
};

const contentOf = async (fileId: string) => {
  const file = await db
    .selectFrom("File")
    .selectAll()
    .where("id", "=", fileId)
    .executeTakeFirstOrThrow();
  return readFile(getStoragePath(file.storageKey), "utf8");
};

const namesIn = async (folderId: string) =>
  [
    ...(await db
      .selectFrom("Folder")
      .selectAll()
      .where("parentId", "=", folderId)
      .where("deletedAt", "is", null)
      .execute()),
    ...(await db
      .selectFrom("File")
      .selectAll()
      .where("folderId", "=", folderId)
      .where("deletedAt", "is", null)
      .execute()),
  ]
    .map((item) => ("originalName" in item ? item.originalName : item.name))
    .sort();

it("copies a file next to itself with a number, keeping its bytes and date", async () => {
  const { actor, rootId, upload } = await drive();
  const modified = new Date("2024-05-01T10:00:00Z");
  const original = await upload(rootId, "coast.txt", "waves", modified);

  const { copies } = await service.copyItems({
    ...actor,
    items: [{ id: original.id, kind: "file" }],
    destinationFolderId: rootId,
  });

  expect(copies).toEqual([
    { id: expect.any(String), kind: "file", name: "coast (1).txt" },
  ]);
  expect(await namesIn(rootId)).toEqual(["coast (1).txt", "coast.txt"]);
  expect(await contentOf(copies[0]!.id)).toBe("waves");
  expect(await contentOf(original.id)).toBe("waves");
  const copy = await db
    .selectFrom("File")
    .selectAll()
    .where("id", "=", copies[0]!.id)
    .executeTakeFirstOrThrow();
  expect(copy.clientModifiedAt).toEqual(modified);
  // Changing the copy must never change the original.
  expect(copy.storageKey).not.toBe(
    (
      await db
        .selectFrom("File")
        .selectAll()
        .where("id", "=", original.id)
        .executeTakeFirstOrThrow()
    ).storageKey,
  );
});

it("makes a new file when a lost one with the same content has the name", async () => {
  const { actor, rootId, upload, folder } = await drive();
  const original = await upload(rootId, "coast.txt", "waves");
  const trip = await folder(rootId, "Trip");
  const lost = await upload(trip.id, "coast.txt", "waves");
  await db
    .updateTable("File")
    .set({ storageStatus: "missing", storageMissingAt: new Date() })
    .where("id", "=", lost.id)
    .execute();

  const { copies } = await service.copyItems({
    ...actor,
    items: [{ id: original.id, kind: "file" }],
    destinationFolderId: trip.id,
  });

  expect(copies).toMatchObject([{ name: "coast (1).txt" }]);
  expect(copies[0]!.id).not.toBe(lost.id);
});

it("copies a folder with its subfolders, empty folders and files", async () => {
  const { actor, rootId, upload, folder } = await drive();
  const trip = await folder(rootId, "Trip");
  const day = await folder(trip.id, "Day 1");
  await folder(day.id, "Empty");
  await upload(trip.id, "plan.txt", "plan");
  await upload(day.id, "photo.txt", "photo");
  const archive = await folder(rootId, "Archive");

  const { copies } = await service.copyItems({
    ...actor,
    items: [{ id: trip.id, kind: "folder" }],
    destinationFolderId: archive.id,
  });

  expect(copies).toEqual([
    { id: expect.any(String), kind: "folder", name: "Trip" },
  ]);
  const copy = copies[0]!.id;
  expect(await namesIn(copy)).toEqual(["Day 1", "plan.txt"]);
  const copiedDay = await db
    .selectFrom("Folder")
    .selectAll()
    .where("parentId", "=", copy)
    .where("name", "=", "Day 1")
    .executeTakeFirstOrThrow();
  expect(await namesIn(copiedDay.id)).toEqual(["Empty", "photo.txt"]);
  const photo = await db
    .selectFrom("File")
    .selectAll()
    .where("folderId", "=", copiedDay.id)
    .executeTakeFirstOrThrow();
  expect(await contentOf(photo.id)).toBe("photo");
  expect(await namesIn(trip.id)).toEqual(["Day 1", "plan.txt"]);
});

it("names a folder copy in the same folder with a number", async () => {
  const { actor, rootId, folder } = await drive();
  const photos = await folder(rootId, "Photos.2024");

  const { copies } = await service.copyItems({
    ...actor,
    items: [{ id: photos.id, kind: "folder" }],
    destinationFolderId: rootId,
  });

  expect(copies[0]!.name).toBe("Photos.2024 (1)");
});

it("refuses to copy a folder into itself", async () => {
  const { actor, rootId, folder } = await drive();
  const trip = await folder(rootId, "Trip");
  const inner = await folder(trip.id, "Inner");

  for (const destinationFolderId of [trip.id, inner.id]) {
    await expect(
      service.copyItems({
        ...actor,
        items: [{ id: trip.id, kind: "folder" }],
        destinationFolderId,
      }),
    ).rejects.toMatchObject({ code: "FOLDER_COPY_CYCLE" });
  }
  expect(await namesIn(inner.id)).toEqual([]);
});

it("stops when the original no longer matches its checksum", async () => {
  const { actor, rootId, upload } = await drive();
  const original = await upload(rootId, "notes.txt", "first");
  const stored = await db
    .selectFrom("File")
    .selectAll()
    .where("id", "=", original.id)
    .executeTakeFirstOrThrow();
  await writeFile(getStoragePath(stored.storageKey), "changed");
  const stagedBefore = await readdir(getStoragePath("tmp"));

  await expect(
    service.copyItems({
      ...actor,
      items: [{ id: original.id, kind: "file" }],
      destinationFolderId: rootId,
    }),
  ).rejects.toMatchObject({ code: "COPY_SOURCE_MISMATCH" });

  expect(await namesIn(rootId)).toEqual(["notes.txt"]);
  expect(await readdir(getStoragePath("tmp"))).toEqual(stagedBefore);
});

it("refuses a copy that does not fit the storage limit", async () => {
  const { id, actor, rootId, upload } = await drive();
  const original = await upload(rootId, "big.txt", "0123456789");
  await db
    .updateTable("User")
    .set({ storageLimitBytes: 15n })
    .where("id", "=", id)
    .returning("id")
    .executeTakeFirstOrThrow();

  await expect(
    service.copyItems({
      ...actor,
      items: [{ id: original.id, kind: "file" }],
      destinationFolderId: rootId,
    }),
  ).rejects.toMatchObject({ code: "USER_STORAGE_QUOTA_EXCEEDED" });
  expect(await namesIn(rootId)).toEqual(["big.txt"]);
});

it("copies into Locked, but never out of it", async () => {
  const { id, actor, rootId, upload, folder } = await drive();
  const lockedRoot = await service.ensureLockedRoot(id);
  const open = { ...actor, lockedOpen: true };
  const note = await upload(rootId, "note.txt", "hidden");

  const {
    copies: [inLocked],
  } = await service.copyItems({
    ...open,
    items: [{ id: note.id, kind: "file" }],
    destinationFolderId: lockedRoot.id,
  });
  expect(
    await db
      .selectFrom("File")
      .selectAll()
      .where("id", "=", inLocked!.id)
      .executeTakeFirstOrThrow(),
  ).toMatchObject({ folderId: lockedRoot.id });
  expect(await contentOf(inLocked!.id)).toBe("hidden");

  const secret = await folder(rootId, "Secret");
  await expect(
    service.copyItems({
      ...open,
      items: [{ id: inLocked!.id, kind: "file" }],
      destinationFolderId: secret.id,
    }),
  ).rejects.toMatchObject({ code: "LOCKED_COPY_OUT" });

  // With Locked closed, Locked can't be reached at all.
  await expect(
    service.copyItems({
      ...actor,
      items: [{ id: note.id, kind: "file" }],
      destinationFolderId: lockedRoot.id,
    }),
  ).rejects.toMatchObject({ code: "LOCKED" });
  expect(await namesIn(lockedRoot.id)).toEqual(["note.txt"]);
  expect(await namesIn(secret.id)).toEqual([]);
});
