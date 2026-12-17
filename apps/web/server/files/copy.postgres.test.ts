import { randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";

import { getPrisma } from "@staaash/db/client";
import { beforeAll, expect, it } from "vite-plus/test";

import { getStoragePath } from "../storage";
import { createFilesService } from "./service";

const db = getPrisma();
const service = createFilesService();

beforeAll(async () => {
  await db.instance.upsert({
    where: { id: "singleton" },
    create: {
      id: "singleton",
      name: "Test drive",
      authSecret: "test-only",
      storageProtocolVersion: 2,
    },
    update: { storageProtocolVersion: 2 },
  });
});

const drive = async (storageLimitBytes: bigint | null = null) => {
  const id = randomUUID();
  await db.user.create({
    data: {
      id,
      email: `${id}@copy.test`,
      storageId: id,
      passwordHash: "test-only",
      storageLimitBytes,
    },
  });
  const root = await db.folder.create({
    data: { ownerUserId: id, name: "Files", isFilesRoot: true },
  });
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
  const file = await db.file.findUniqueOrThrow({ where: { id: fileId } });
  return readFile(getStoragePath(file.storageKey), "utf8");
};

const namesIn = async (folderId: string) =>
  [
    ...(await db.folder.findMany({
      where: { parentId: folderId, deletedAt: null },
    })),
    ...(await db.file.findMany({ where: { folderId, deletedAt: null } })),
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
  const copy = await db.file.findUniqueOrThrow({
    where: { id: copies[0]!.id },
  });
  expect(copy.clientModifiedAt).toEqual(modified);
  // Changing the copy must never change the original.
  expect(copy.storageKey).not.toBe(
    (await db.file.findUniqueOrThrow({ where: { id: original.id } }))
      .storageKey,
  );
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
  const copiedDay = await db.folder.findFirstOrThrow({
    where: { parentId: copy, name: "Day 1" },
  });
  expect(await namesIn(copiedDay.id)).toEqual(["Empty", "photo.txt"]);
  const photo = await db.file.findFirstOrThrow({
    where: { folderId: copiedDay.id },
  });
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
  const stored = await db.file.findUniqueOrThrow({
    where: { id: original.id },
  });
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
  await db.user.update({ where: { id }, data: { storageLimitBytes: 15n } });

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
    await db.file.findUniqueOrThrow({ where: { id: inLocked!.id } }),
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
