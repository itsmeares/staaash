import { createHash, randomUUID } from "node:crypto";
import { access, mkdir, readFile, rm, writeFile } from "node:fs/promises";

import { getDb, sql } from "@staaash/db/client";
import {
  ensureBackgroundJobScheduled,
  STAGING_CLEANUP_JOB_KIND,
} from "@staaash/db/jobs";
import {
  afterEach,
  beforeAll,
  expect,
  it,
  onTestFinished,
  vi,
} from "vite-plus/test";

import { recoverStorageMutations } from "../../../worker/src/handlers/storage-mutation-recovery.js";
import { countRows } from "../count-rows.test-helper";
import { whileRefusing } from "../refuse-changes.test-helper";
import { getStoragePath } from "../storage";
import type { UploadRequestItem } from "../uploads";
import { openStoredFile, sendStoredFile } from "./open-stored-file";
import { filesRepository } from "./repository";
import { clearTrash } from "./clear-trash";
import { createFilesService, filesService } from "./service";
import { createInstance, createOwner, insert } from "../plain-sql.test-helper";
import { getWorkerStoragePaths } from "../../../worker/src/storage-maintenance.js";

vi.mock("@staaash/db/jobs", async (importOriginal) => {
  const original = await importOriginal<typeof import("@staaash/db/jobs")>();
  return {
    ...original,
    ensureBackgroundJobScheduled: vi.fn(original.ensureBackgroundJobScheduled),
  };
});

/** Files the disk gives an error for, by the end of their path. */
const unreadable = vi.hoisted(() => new Set<string>());

vi.mock("@staaash/db/trash-purge", async (importOriginal) => {
  const original =
    await importOriginal<typeof import("@staaash/db/trash-purge")>();
  return {
    ...original,
    checksumIfDeterminable: (async (filesRoot, storageKey) => {
      if ([...unreadable].some((name) => storageKey.endsWith(name)))
        throw Object.assign(new Error("EIO: i/o error, read"), { code: "EIO" });
      return original.checksumIfDeterminable(filesRoot, storageKey);
    }) satisfies typeof original.checksumIfDeterminable,
  };
});

const db = getDb();
const service = createFilesService();

beforeAll(() => createInstance());

afterEach(() => {
  vi.restoreAllMocks();
  unreadable.clear();
});

const drive = async () => {
  const { id, rootId, actor } = await createOwner();
  return {
    id,
    actor,
    rootId,
    folder: async (name: string, parentId = rootId) =>
      (await service.createFolder({ ...actor, parentId, name })).folder,
    upload: (
      name: string,
      text: string,
      folderId = rootId,
      options: Partial<UploadRequestItem> = {},
    ) =>
      service.uploadFiles({
        ...actor,
        folderId,
        idempotencyKey: randomUUID(),
        items: [
          {
            clientKey: name,
            originalName: name,
            conflictStrategy: "fail",
            file: new File([text], name),
            ...options,
          },
        ],
      }),
    names: async (folderId = rootId) => {
      const listing = await service.getFilesListing({ ...actor, folderId });
      return [...listing.childFolders, ...listing.files]
        .map((item) => item.name)
        .sort();
    },
  };
};

type Drive = Awaited<ReturnType<typeof drive>>;

const place = async (
  owner: Drive,
  name: string,
  text: string,
  folderId?: string,
) => (await owner.upload(name, text, folderId)).uploadedFiles[0]!;

const fileRow = (id: string) =>
  db
    .selectFrom("File")
    .selectAll()
    .where("id", "=", id)
    .executeTakeFirstOrThrow();

const onDisk = async (id: string) =>
  readFile(getStoragePath((await fileRow(id)).storageKey), "utf8");

const isMissing = (storageKey: string) =>
  access(getStoragePath(storageKey)).then(
    () => false,
    () => true,
  );

/** A file the last storage check did not find. */
const addMissingFile = (owner: Drive, name: string) =>
  db
    .insertInto("File")
    .values({
      ownerUserId: owner.id,
      folderId: owner.rootId,
      originalName: name,
      storageKey: `files/${owner.id}/${name}`,
      mimeType: "text/plain",
      sizeBytes: 4,
      storageStatus: "missing",
    })
    .returningAll()
    .executeTakeFirstOrThrow();

/** Takes a file's bytes away, as a failing disk does. */
const loseContent = async (id: string, { noticed = true } = {}) => {
  await rm(getStoragePath((await fileRow(id)).storageKey));
  if (noticed)
    await db
      .updateTable("File")
      .set({ storageStatus: "missing", storageMissingAt: new Date() })
      .where("id", "=", id)
      .execute();
};

const versionsOf = (fileId: string) =>
  db
    .selectFrom("FileVersion")
    .selectAll()
    .where("fileId", "=", fileId)
    .execute();

it("lists a file whose content is missing, and says so", async () => {
  const owner = await drive();
  await place(owner, "available.txt", "here");
  await addMissingFile(owner, "missing.txt");

  const { files } = await service.getFilesListing({
    ...owner.actor,
    folderId: owner.rootId,
  });
  expect(
    Object.fromEntries(files.map((file) => [file.name, file.contentMissing])),
  ).toEqual({ "available.txt": false, "missing.txt": true });
});

it.each(["fail", "replace", "safeRename"] as const)(
  "puts a lost file back when the same content is uploaded with %s",
  async (conflictStrategy) => {
    const owner = await drive();
    const file = await place(owner, "photo.txt", "kept");
    await loseContent(file.id);

    const result = await owner.upload("photo.txt", "kept", undefined, {
      conflictStrategy,
    });

    expect(result.conflicts).toEqual([]);
    expect(result.uploadedFiles).toMatchObject([
      { id: file.id, contentMissing: false },
    ]);
    await expect(owner.names()).resolves.toEqual(["photo.txt"]);
    expect(await fileRow(file.id)).toMatchObject({
      storageStatus: "available",
      storageMissingAt: null,
    });
    await expect(onDisk(file.id)).resolves.toBe("kept");
    await expect(versionsOf(file.id)).resolves.toEqual([]);
  },
);

it("asks before other content takes the place of a lost file", async () => {
  const owner = await drive();
  const file = await place(owner, "photo.txt", "first");
  await loseContent(file.id);

  const asked = await owner.upload("photo.txt", "other");
  expect(asked.uploadedFiles).toEqual([]);
  expect(asked.conflicts).toHaveLength(1);
  await expect(
    service.findUploadNameConflicts({
      ...owner.actor,
      folderId: owner.rootId,
      names: ["photo.txt"],
    }),
  ).resolves.toMatchObject({
    taken: [
      {
        id: file.id,
        lostContent: {
          sizeBytes: 5,
          checksum: createHash("sha256").update("first").digest("hex"),
        },
      },
    ],
  });

  const both = await owner.upload("photo.txt", "other", undefined, {
    conflictStrategy: "safeRename",
  });
  expect(both.uploadedFiles[0]?.name).toBe("photo (1).txt");
  expect((await fileRow(file.id)).storageStatus).toBe("missing");

  const replaced = await owner.upload("photo.txt", "other", undefined, {
    conflictStrategy: "replace",
  });
  expect(replaced.uploadedFiles[0]?.id).toBe(file.id);
  await expect(onDisk(file.id)).resolves.toBe("other");
  await expect(versionsOf(file.id)).resolves.toEqual([]);
});

it("keeps damaged bytes as an older version when a file is replaced", async () => {
  const owner = await drive();
  const file = await place(owner, "photo.txt", "whole photo");
  await writeFile(getStoragePath((await fileRow(file.id)).storageKey), "whol");
  await db
    .updateTable("File")
    .set({ storageStatus: "missing", storageMissingAt: new Date() })
    .where("id", "=", file.id)
    .execute();

  await owner.upload("photo.txt", "whole photo");

  await expect(onDisk(file.id)).resolves.toBe("whole photo");
  const versions = await versionsOf(file.id);
  expect(versions).toMatchObject([{ sizeBytes: 4n }]);
  await expect(
    readFile(getStoragePath(versions[0]!.storageKey), "utf8"),
  ).resolves.toBe("whol");
});

it.each([
  ["changed", "WHOLE photo"],
  ["cut off", "whol"],
])(
  "stops at a file that was %s on the disk, then gives it as it is until it is replaced",
  async (_what, damage) => {
    const owner = await drive();
    const file = await place(owner, "photo.txt", "whole photo");
    await writeFile(
      getStoragePath((await fileRow(file.id)).storageKey),
      damage,
    );
    const download = async () => {
      const stored = (await filesRepository.findFileById(file.id))!;
      const response = await sendStoredFile(
        new Request("http://localhost"),
        (await openStoredFile(stored))!,
        stored,
        "text/plain",
      );
      return response?.text();
    };
    const damagedAt = async () => (await fileRow(file.id)).storageDamagedAt;

    // Same size: it breaks off at the end. Another size: it never starts.
    const first = download();
    if (damage.length === "whole photo".length)
      await expect(first).rejects.toThrow();
    else await expect(first).resolves.toBeUndefined();
    await vi.waitFor(async () => expect(await damagedAt()).not.toBeNull());
    await expect(download()).resolves.toBe(damage);
    expect(await damagedAt()).not.toBeNull();

    // Put right on the disk: a whole download finds that out.
    const { storageKey } = await fileRow(file.id);
    await writeFile(getStoragePath(storageKey), "whole photo");
    await expect(download()).resolves.toBe("whole photo");
    expect(await damagedAt()).toBeNull();
    await writeFile(getStoragePath(storageKey), damage);
    await download().catch(() => undefined);
    await vi.waitFor(async () => expect(await damagedAt()).not.toBeNull());

    await owner.upload("photo.txt", "whole photo", undefined, {
      conflictStrategy: "replace",
    });
    expect(await damagedAt()).toBeNull();
    await expect(download()).resolves.toBe("whole photo");
  },
);

it("moves a folder with a file in it that was cut off on the disk", async () => {
  const owner = await drive();
  const trip = await owner.folder("Trip");
  const file = await place(owner, "photo.txt", "whole photo", trip.id);
  await writeFile(getStoragePath((await fileRow(file.id)).storageKey), "whol");
  await db
    .updateTable("File")
    .set({ storageDamagedAt: new Date() })
    .where("id", "=", file.id)
    .execute();

  await service.renameFolder({
    ...owner.actor,
    folderId: trip.id,
    name: "Holiday",
  });

  const after = await fileRow(file.id);
  expect(after.storageKey).toContain("/Holiday/");
  await expect(onDisk(file.id)).resolves.toBe("whol");
  // Still known by the content it should have.
  expect(after.storageDamagedAt).not.toBeNull();
  expect(after.contentChecksum).toBe(
    createHash("sha256").update("whole photo").digest("hex"),
  );
});

it("moves, trashes and replaces a damaged file the disk can't read", async () => {
  const owner = await drive();
  const trip = await owner.folder("Trip");
  const file = await place(owner, "bad.txt", "whole", trip.id);
  const target = { ...owner.actor, fileId: file.id };
  await db
    .updateTable("File")
    .set({ storageDamagedAt: new Date() })
    .where("id", "=", file.id)
    .execute();
  unreadable.add("bad.txt");

  await service.renameFile({ ...target, name: "still bad.txt" });
  await service.renameFolder({
    ...owner.actor,
    folderId: trip.id,
    name: "Holiday",
  });
  await service.trashFile(target);
  await service.restoreFile(target);
  // The same content is the repair here, not a file that is already there.
  await owner.upload("still bad.txt", "whole", trip.id, {
    conflictStrategy: "replace",
  });

  expect((await fileRow(file.id)).storageDamagedAt).toBeNull();
  await expect(onDisk(file.id)).resolves.toBe("whole");
  // Nobody could read what was there, so it is kept.
  await expect(versionsOf(file.id)).resolves.toHaveLength(1);
});

it("never learns a lost file's content from the damaged bytes on disk", async () => {
  const owner = await drive();
  const trip = await owner.folder("Trip");
  const file = await place(owner, "photo.txt", "whole photo", trip.id);
  await writeFile(getStoragePath((await fileRow(file.id)).storageKey), "whol");
  await db
    .updateTable("File")
    .set({ storageStatus: "missing", contentChecksum: null })
    .where("id", "=", file.id)
    .execute();

  await service.renameFolder({
    ...owner.actor,
    folderId: trip.id,
    name: "Journey",
  });
  expect((await fileRow(file.id)).contentChecksum).toBeNull();
  await service.trashFile({ ...owner.actor, fileId: file.id });
  expect((await fileRow(file.id)).contentChecksum).toBeNull();
});

it("marks a file whose lost content nobody noticed yet instead of getting stuck", async () => {
  const owner = await drive();
  const file = await place(owner, "photo.txt", "first");
  await loseContent(file.id, { noticed: false });
  const target = { ...owner.actor, fileId: file.id };

  await expect(
    service.renameFile({ ...target, name: "new.txt" }),
  ).rejects.toMatchObject({ code: "FILE_CONTENT_MISSING" });
  expect((await fileRow(file.id)).storageStatus).toBe("missing");
  await service.trashFile(target);
  await expect(owner.names()).resolves.toEqual([]);

  const second = await place(owner, "photo.txt", "second");
  await loseContent(second.id, { noticed: false });
  const replaced = await owner.upload("photo.txt", "third", undefined, {
    conflictStrategy: "replace",
  });
  expect(replaced.uploadedFiles[0]?.id).toBe(second.id);
  await expect(onDisk(second.id)).resolves.toBe("third");
});

it("says a lost file has the name when a folder or another file wants it", async () => {
  const owner = await drive();
  const other = await place(owner, "other.txt", "other");
  await addMissingFile(owner, "photo.txt");

  await expect(owner.folder("photo.txt")).rejects.toMatchObject({
    code: "FOLDER_NAME_CONFLICT",
  });
  await expect(
    service.renameFile({
      ...owner.actor,
      fileId: other.id,
      name: "photo.txt",
    }),
  ).rejects.toMatchObject({ code: "FILE_NAME_CONFLICT" });
});

it("trashes, restores and deletes a lost file", async () => {
  const owner = await drive();
  const file = await place(owner, "photo.txt", "kept");
  await loseContent(file.id);
  const target = { ...owner.actor, fileId: file.id };

  await service.trashFile(target);
  await expect(owner.names()).resolves.toEqual([]);
  await service.restoreFile(target);
  await expect(owner.names()).resolves.toEqual(["photo.txt"]);
  await owner.upload("photo.txt", "kept");
  await expect(onDisk(file.id)).resolves.toBe("kept");

  await loseContent(file.id);
  await service.trashFile(target);
  await service.deleteFile(target);
  await expect(fileRow(file.id)).rejects.toThrow();
});

it("renames, trashes, restores and empties a folder that holds a lost file", async () => {
  const owner = await drive();
  const folder = await owner.folder("Trip");
  const kept = await place(owner, "kept.txt", "kept", folder.id);
  const lost = await place(owner, "lost.txt", "lost", folder.id);
  await loseContent(lost.id);
  const target = { ...owner.actor, folderId: folder.id };

  await service.renameFolder({ ...target, name: "Holiday" });
  await expect(onDisk(kept.id)).resolves.toBe("kept");
  await owner.upload("lost.txt", "lost", folder.id);
  await expect(onDisk(lost.id)).resolves.toBe("lost");

  await loseContent(lost.id);
  await service.trashFolder(target);
  await service.restoreFolder(target);
  await expect(owner.names(folder.id)).resolves.toEqual([
    "kept.txt",
    "lost.txt",
  ]);
  await service.trashFolder(target);
  await clearTrash(owner.actor, randomUUID());
  await expect(fileRow(lost.id)).rejects.toThrow();
  await expect(fileRow(kept.id)).rejects.toThrow();
});

it("lets only the owner set a folder's color and icon", async () => {
  const owner = await drive();
  const other = await drive();
  const folder = await owner.folder("Taxes");

  await expect(
    service.setFolderAppearance({
      ...owner.actor,
      folderId: folder.id,
      color: "#112233",
      icon: "Star",
    }),
  ).resolves.toMatchObject({ color: "#112233", icon: "Star" });
  await expect(
    service.setFolderAppearance({
      ...other.actor,
      folderId: folder.id,
      color: "red",
    }),
  ).rejects.toMatchObject({ name: "FilesError" });
});

it("refuses a new folder where a folder or a file has the name", async () => {
  const owner = await drive();
  await owner.folder("Photos");
  await place(owner, "Plans", "plans");

  for (const name of ["Photos", "Plans"])
    await expect(owner.folder(name)).rejects.toMatchObject({
      code: "FOLDER_NAME_CONFLICT",
    });
  await expect(owner.names()).resolves.toEqual(["Photos", "Plans"]);
});

it("makes no folders through the name of a file whose content is missing", async () => {
  const owner = await drive();
  await addMissingFile(owner, "Lost");

  await expect(
    service.ensureFolderPaths({
      ...owner.actor,
      parentId: owner.rootId,
      paths: ["Fine", "Lost/Inside"],
    }),
  ).rejects.toMatchObject({ code: "FOLDER_NAME_CONFLICT" });
  await expect(owner.names()).resolves.toEqual(["Lost"]);
});

it("makes no folder for a path that leaves its parent", async () => {
  const owner = await drive();

  await expect(
    service.ensureFolderPaths({
      ...owner.actor,
      parentId: owner.rootId,
      paths: ["Fine", "Project/../private"],
    }),
  ).rejects.toMatchObject({ code: "FOLDER_NAME_INVALID" });
  await expect(owner.names()).resolves.toEqual([]);
});

it("answers each spelling of a folder path with the same folder", async () => {
  const owner = await drive();

  const { folders } = await service.ensureFolderPaths({
    ...owner.actor,
    parentId: owner.rootId,
    paths: ["Project/src", " Project/src"],
  });

  expect(folders.map(({ path: asked }) => asked)).toEqual([
    "Project/src",
    " Project/src",
  ]);
  expect(folders[1]!.folderId).toBe(folders[0]!.folderId);
  const file = await place(
    owner,
    "index.ts",
    "export {}",
    folders[0]!.folderId,
  );
  expect((await fileRow(file.id)).storageKey).toBe(
    `files/${owner.id}/Project/src/index.ts`,
  );
  await expect(onDisk(file.id)).resolves.toBe("export {}");
});

it("moves trashed items along when the folder they came from is renamed", async () => {
  const owner = await drive();
  const parent = await owner.folder("Parent");
  const child = await owner.folder("Child", parent.id);
  const active = await place(owner, "active.txt", "active", child.id);
  const loose = await place(owner, "loose.txt", "loose", child.id);
  const tree = await owner.folder("Tree", child.id);
  const inside = await place(owner, "inside.txt", "inside", tree.id);
  await service.trashFile({ ...owner.actor, fileId: loose.id });
  await service.trashFolder({ ...owner.actor, folderId: tree.id });

  await service.renameFolder({
    ...owner.actor,
    folderId: parent.id,
    name: "Renamed",
  });

  const restoreLocation = {
    kind: "original-parent",
    folderId: child.id,
    pathLabel: "Files / Renamed / Child",
  };
  await expect(service.listTrashFolders(owner.actor)).resolves.toMatchObject({
    files: [
      {
        originalPathLabel: "Files / Renamed / Child / loose.txt",
        restoreLocation,
      },
    ],
    items: [
      { originalPathLabel: "Files / Renamed / Child / Tree", restoreLocation },
    ],
  });
  await service.restoreFile({ ...owner.actor, fileId: loose.id });
  await service.restoreFolder({ ...owner.actor, folderId: tree.id });
  for (const [file, text, name] of [
    [active, "active", "active.txt"],
    [loose, "loose", "loose.txt"],
    [inside, "inside", "Tree/inside.txt"],
  ] as const) {
    await expect(fileRow(file.id)).resolves.toMatchObject({
      storageKey: `files/${owner.id}/Renamed/Child/${name}`,
      deletedAt: null,
    });
    await expect(onDisk(file.id)).resolves.toBe(text);
  }
});

it("leaves a trashed folder alone when another folder with its name is renamed", async () => {
  const owner = await drive();
  const old = await owner.folder("Parent");
  const oldFile = await place(owner, "old.txt", "old parent", old.id);
  await service.trashFolder({ ...owner.actor, folderId: old.id });
  const parent = await owner.folder("Parent");

  await service.renameFolder({
    ...owner.actor,
    folderId: parent.id,
    name: "Renamed",
  });

  const trash = await service.listTrashFolders(owner.actor);
  expect(trash.items.map((item) => item.originalPathLabel)).toEqual([
    "Files / Parent",
  ]);
  await expect(onDisk(oldFile.id)).resolves.toBe("old parent");
  await expect(
    service.restoreFolder({ ...owner.actor, folderId: old.id }),
  ).resolves.toMatchObject({
    restoredTo: { kind: "original-parent", folderId: owner.rootId },
  });
  expect((await fileRow(oldFile.id)).storageKey).toBe(
    `files/${owner.id}/Parent/old.txt`,
  );
  await expect(owner.names()).resolves.toEqual(["Parent", "Renamed"]);
});

it("renames, moves, trashes, restores, and deletes a file", async () => {
  const owner = await drive();
  const archive = await owner.folder("Archive");
  const file = await place(owner, "notes.txt", "hello world");
  const target = { ...owner.actor, fileId: file.id };

  const renamed = await service.renameFile({ ...target, name: "renamed.txt" });
  expect(renamed.file?.name).toBe("renamed.txt");
  await expect(onDisk(file.id)).resolves.toBe("hello world");

  const moved = await service.moveFile({
    ...target,
    destinationFolderId: archive.id,
  });
  expect(moved.file?.folderId).toBe(archive.id);
  await expect(onDisk(file.id)).resolves.toBe("hello world");

  const trashed = await service.trashFile(target);
  expect(trashed.file?.deletedAt).not.toBeNull();
  await expect(
    isMissing(`files/${owner.id}/Archive/renamed.txt`),
  ).resolves.toBe(true);
  await expect(onDisk(file.id)).resolves.toBe("hello world");

  const restored = await service.restoreFile(target);
  expect(restored.file?.folderId).toBe(archive.id);
  await expect(
    readFile(getStoragePath(`files/${owner.id}/Archive/renamed.txt`), "utf8"),
  ).resolves.toBe("hello world");

  await service.trashFile(target);
  const { storageKey } = await fileRow(file.id);
  await expect(service.deleteFile(target)).resolves.toMatchObject({
    deletedFileId: file.id,
  });
  await expect(isMissing(storageKey)).resolves.toBe(true);
  await expect(
    countRows(db.selectFrom("File").where("id", "=", file.id)),
  ).resolves.toBe(0);
});

it("leaves a new file alone when it takes the old name of one deleted right after its rename", async () => {
  const owner = await drive();
  const file = await place(owner, "notes.txt", "first");
  const target = { ...owner.actor, fileId: file.id };
  const findFileById = filesRepository.findFileById.bind(filesRepository);
  let reads = 0;
  let next: { id: string } | undefined;
  // The rename reads the file before and after; the rest happens in between.
  const spy = vi
    .spyOn(filesRepository, "findFileById")
    .mockImplementation(async (...input) => {
      reads += 1;
      if (reads === 2) {
        spy.mockRestore();
        await service.trashFile(target);
        await service.deleteFile(target);
        next = await place(owner, "notes.txt", "second");
      }
      return findFileById(...input);
    });

  await expect(
    service.renameFile({ ...target, name: "renamed.txt" }),
  ).rejects.toMatchObject({ code: "FILE_NOT_FOUND" });

  await expect(owner.names()).resolves.toEqual(["notes.txt"]);
  await expect(onDisk(next!.id)).resolves.toBe("second");
});

it("gives an upload a free name when the person keeps both", async () => {
  const owner = await drive();
  const first = await place(owner, "photo.txt", "one");

  const result = await owner.upload("photo.txt", "two", undefined, {
    conflictStrategy: "safeRename",
  });

  expect(result.conflicts).toEqual([]);
  expect(result.uploadedFiles[0]?.name).toBe("photo (1).txt");
  await expect(onDisk(first.id)).resolves.toBe("one");
  await expect(onDisk(result.uploadedFiles[0]!.id)).resolves.toBe("two");
});

it("names the item an upload clashes with", async () => {
  const owner = await drive();
  const folder = await owner.folder("Receipts");

  const result = await owner.upload("Receipts", "contents");

  expect(result.uploadedFiles).toEqual([]);
  expect(result.conflicts).toMatchObject([
    {
      clientKey: "Receipts",
      existingKind: "folder",
      existingId: folder.id,
      existingName: "Receipts",
    },
  ]);
});

it("keeps one of two uploads that take the same name at once", async () => {
  const owner = await drive();

  const results = await Promise.allSettled(
    ["first", "second"].map((text) => owner.upload("race.txt", text)),
  );

  const saved = results.flatMap((result) =>
    result.status === "fulfilled" ? result.value.uploadedFiles : [],
  );
  expect(saved).toHaveLength(1);
  await expect(owner.names()).resolves.toEqual(["race.txt"]);
  const winner = results.findIndex(
    (result) =>
      result.status === "fulfilled" && result.value.uploadedFiles.length > 0,
  );
  await expect(onDisk(saved[0]!.id)).resolves.toBe(["first", "second"][winner]);
});

it.each([
  { name: "photo.jpg", previews: ["thumbnail"] },
  { name: "DSC_0001.NEF", previews: ["photo", "thumbnail"] },
])("queues $previews for a new $name", async ({ name, previews }) => {
  const owner = await drive();
  const file = await place(owner, name, "content");

  await vi.waitFor(async () => {
    const queued = await db
      .selectFrom("BackgroundJob")
      .select("payloadJson")
      .where(sql`"payloadJson" ->> 'fileId'`, "=", file.id)
      .execute();
    expect(
      queued
        .map(({ payloadJson }) => (payloadJson as { kind: string }).kind)
        .sort(),
    ).toEqual(previews);
  }, 10_000);
});

it("saves an upload even when its cleanup cannot be scheduled", async () => {
  const owner = await drive();
  const error = new Error("Scheduler unavailable");
  const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);

  const schedule = vi
    .mocked(ensureBackgroundJobScheduled)
    .getMockImplementation()!;
  onTestFinished(() => {
    vi.mocked(ensureBackgroundJobScheduled).mockImplementation(schedule);
  });
  vi.mocked(ensureBackgroundJobScheduled).mockImplementation((job) =>
    job.kind === STAGING_CLEANUP_JOB_KIND
      ? Promise.reject(error)
      : schedule(job),
  );

  const { uploadedFiles } = await service.uploadFiles({
    ...owner.actor,
    folderId: owner.rootId,
    items: [
      {
        clientKey: "saved",
        originalName: "saved.txt",
        conflictStrategy: "fail",
        file: new File(["saved bytes"], "saved.txt"),
      },
    ],
  });

  await expect(onDisk(uploadedFiles[0]!.id)).resolves.toBe("saved bytes");
  await vi.waitFor(() =>
    expect(warn).toHaveBeenCalledWith(
      "[files] Failed to schedule staging cleanup.",
      error,
    ),
  );
});

it("moves a folder to trash and back with everything in it as one entry", async () => {
  const owner = await drive();
  const parent = await owner.folder("Parent");
  const child = await owner.folder("Z-child", parent.id);
  const grandchild = await owner.folder("A-grandchild", child.id);
  const file = await place(owner, "inside.txt", "nested", grandchild.id);

  await service.trashFolder({ ...owner.actor, folderId: parent.id });

  await expect(owner.names()).resolves.toEqual([]);
  const trash = await service.listTrashFolders(owner.actor);
  expect(trash.items.map((item) => item.folder.id)).toEqual([parent.id]);
  expect(trash.files).toEqual([]);

  await expect(
    service.restoreFolder({ ...owner.actor, folderId: parent.id }),
  ).resolves.toMatchObject({ restoredTo: { folderId: owner.rootId } });
  await expect(owner.names()).resolves.toEqual(["Parent"]);
  await expect(owner.names(parent.id)).resolves.toEqual(["Z-child"]);
  await expect(owner.names(child.id)).resolves.toEqual(["A-grandchild"]);
  await expect(owner.names(grandchild.id)).resolves.toEqual(["inside.txt"]);
  await expect(
    readFile(
      getStoragePath(
        `files/${owner.id}/Parent/Z-child/A-grandchild/inside.txt`,
      ),
      "utf8",
    ),
  ).resolves.toBe("nested");
  expect((await fileRow(file.id)).deletedAt).toBeNull();
});

it("empties the trash and leaves everything else alone", async () => {
  const owner = await drive();
  const archive = await owner.folder("Archive");
  const nested = await place(owner, "nested.txt", "nested", archive.id);
  const loose = await place(owner, "loose.txt", "loose");
  const kept = await place(owner, "kept.txt", "kept");
  const preview = `derivatives/${loose.id}/thumbnail`;
  await mkdir(getStoragePath(`derivatives/${loose.id}`), { recursive: true });
  await writeFile(getStoragePath(preview), "small picture");
  await insert("MediaDerivative", {
    fileId: loose.id,
    kind: "thumbnail",
    profile: "thumb-480",
    status: "ready",
    storageKey: preview,
    mimeType: "image/jpeg",
    sizeBytes: 13,
    generatedAt: new Date(),
  });
  await expect(
    service.deleteFile({ ...owner.actor, fileId: loose.id }),
  ).rejects.toMatchObject({ code: "FILE_DELETE_REQUIRES_TRASH" });
  await expect(onDisk(loose.id)).resolves.toBe("loose");
  await service.trashFile({ ...owner.actor, fileId: loose.id });
  await service.trashFolder({ ...owner.actor, folderId: archive.id });
  const trashedKeys = [
    preview,
    (await fileRow(nested.id)).storageKey,
    (await fileRow(loose.id)).storageKey,
  ];

  await expect(clearTrash(owner.actor, randomUUID())).resolves.toMatchObject({
    result: { deletedFolderCount: 1, deletedFileCount: 2 },
  });

  await expect(owner.names()).resolves.toEqual(["kept.txt"]);
  await expect(onDisk(kept.id)).resolves.toBe("kept");
  const trash = await service.listTrashFolders(owner.actor);
  expect([...trash.items, ...trash.files]).toEqual([]);
  for (const key of trashedKeys)
    await expect(isMissing(key)).resolves.toBe(true);
});

it("does not empty items restored, or trashed again, since the person pressed it", async () => {
  const owner = await drive();
  const back = await owner.folder("Back");
  const backFile = await place(owner, "back.txt", "back", back.id);
  const again = await place(owner, "again.txt", "again");
  await service.trashFolder({ ...owner.actor, folderId: back.id });
  await service.trashFile({ ...owner.actor, fileId: again.id });
  const pressed = await service.listTrashFolders(owner.actor);
  expect([...pressed.items, ...pressed.files]).toHaveLength(2);
  await service.restoreFolder({ ...owner.actor, folderId: back.id });
  await service.restoreFile({ ...owner.actor, fileId: again.id });
  await service.trashFile({ ...owner.actor, fileId: again.id });

  vi.spyOn(filesService, "listTrashFolders").mockResolvedValueOnce(pressed);
  await expect(clearTrash(owner.actor, randomUUID())).resolves.toMatchObject({
    result: { deletedFolderCount: 0, deletedFileCount: 0 },
  });

  await expect(owner.names()).resolves.toEqual(["Back"]);
  await expect(onDisk(backFile.id)).resolves.toBe("back");
  const trash = await service.listTrashFolders(owner.actor);
  expect(trash.files.map((item) => item.file.id)).toEqual([again.id]);
  await expect(onDisk(again.id)).resolves.toBe("again");
});

/** What the worker does with the owner's unfinished changes a moment later. */
const recover = async (owner: Drive) => {
  await db
    .updateTable("StorageMutation")
    .set({ leaseExpiresAt: new Date(0), nextAttemptAt: new Date(0) })
    .where("ownerUserId", "=", owner.id)
    .where("status", "in", ["retrying", "finalizing"])
    .execute();
  await recoverStorageMutations({
    storagePaths: getWorkerStoragePaths(),
  });
};

it("finishes a folder rename the database refused, with its trashed items", async () => {
  const owner = await drive();
  const parent = await owner.folder("Parent");
  const active = await place(owner, "active.txt", "active", parent.id);
  const loose = await place(owner, "loose.txt", "loose", parent.id);
  await service.trashFile({ ...owner.actor, fileId: loose.id });

  await whileRefusing(
    { event: "UPDATE", table: "Folder", when: `OLD.id = '${parent.id}'` },
    async () => {
      await expect(
        service.renameFolder({
          ...owner.actor,
          folderId: parent.id,
          name: "Renamed",
        }),
      ).rejects.toThrow();
      await expect(owner.names()).resolves.toEqual(["Parent"]);
    },
  );
  await recover(owner);

  await expect(owner.names()).resolves.toEqual(["Renamed"]);
  expect((await fileRow(active.id)).storageKey).toBe(
    `files/${owner.id}/Renamed/active.txt`,
  );
  await expect(onDisk(active.id)).resolves.toBe("active");
  await expect(onDisk(loose.id)).resolves.toBe("loose");
});

it("finishes a rename that was saved right before the database failed", async () => {
  const owner = await drive();
  const file = await place(owner, "old.txt", "text");

  await whileRefusing(
    {
      event: "UPDATE",
      table: "StorageMutation",
      when: `NEW."ownerUserId" = '${owner.id}' AND NEW.status = 'succeeded'`,
    },
    () =>
      service
        .renameFile({ ...owner.actor, fileId: file.id, name: "new.txt" })
        .catch(() => undefined),
  );
  await recover(owner);

  const changes = await db
    .selectFrom("StorageMutation")
    .select("status")
    .where("ownerUserId", "=", owner.id)
    .where("kind", "=", "file_rename")
    .execute();
  expect(changes).toEqual([{ status: "succeeded" }]);
  await expect(owner.names()).resolves.toEqual(["new.txt"]);
  await expect(onDisk(file.id)).resolves.toBe("text");
});

it("finishes a replace the database refused, and keeps the old content as a version", async () => {
  const owner = await drive();
  const file = await place(owner, "replace.txt", "before");

  await whileRefusing(
    { event: "UPDATE", table: "File", when: `OLD.id = '${file.id}'` },
    async () => {
      await expect(
        owner.upload("replace.txt", "after", undefined, {
          conflictStrategy: "replace",
        }),
      ).rejects.toThrow();
      expect((await fileRow(file.id)).contentChecksum).toBe(
        createHash("sha256").update("before").digest("hex"),
      );
    },
  );
  await recover(owner);

  await expect(onDisk(file.id)).resolves.toBe("after");
  const versions = await db
    .selectFrom("FileVersion")
    .select("storageKey")
    .where("fileId", "=", file.id)
    .execute();
  expect(versions).toHaveLength(1);
  await expect(
    readFile(getStoragePath(versions[0]!.storageKey), "utf8"),
  ).resolves.toBe("before");
});

it("finishes putting a lost file back after the database refused it", async () => {
  const owner = await drive();
  const file = await place(owner, "photo.txt", "kept");
  await loseContent(file.id);

  await whileRefusing(
    { event: "UPDATE", table: "File", when: `OLD.id = '${file.id}'` },
    () => expect(owner.upload("photo.txt", "kept")).rejects.toThrow(),
  );
  await recover(owner);

  await expect(onDisk(file.id)).resolves.toBe("kept");
  expect((await fileRow(file.id)).storageStatus).toBe("available");
});

it("keeps a file's bytes until the database lets go of it, then finishes deleting", async () => {
  const owner = await drive();
  const file = await place(owner, "trash-me.txt", "still here");
  const target = { ...owner.actor, fileId: file.id };
  await service.trashFile(target);

  const setAside = await whileRefusing(
    { event: "DELETE", table: "File", when: `OLD.id = '${file.id}'` },
    async () => {
      await expect(service.deleteFile(target)).rejects.toThrow();
      const trash = await service.listTrashFolders(owner.actor);
      expect(trash.files.map((item) => item.file.id)).toEqual([file.id]);
      const { targetKey } = await db
        .selectFrom("StorageMutationStep")
        .innerJoin("StorageMutation as change", "change.id", "mutationId")
        .select("targetKey")
        .where("change.ownerUserId", "=", owner.id)
        .where("change.kind", "=", "file_purge")
        .where("action", "=", "rename")
        .executeTakeFirstOrThrow();
      await expect(readFile(getStoragePath(targetKey!), "utf8")).resolves.toBe(
        "still here",
      );
      return targetKey!;
    },
  );
  await recover(owner);

  await expect(isMissing(setAside)).resolves.toBe(true);
  await expect(
    countRows(db.selectFrom("File").where("id", "=", file.id)),
  ).resolves.toBe(0);
});
