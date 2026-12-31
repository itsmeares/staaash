import { randomUUID } from "node:crypto";
import {
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import path from "node:path";

import { getDb, sql } from "@staaash/db/client";
import { StorageMutationAbruptInterruptionError } from "@staaash/db/storage-mutation-executor";
import {
  applyStorageReviewChoice,
  refreshStorageReviewInspection,
} from "@staaash/db/storage-review";
import { afterEach, beforeAll, expect, it, vi } from "vite-plus/test";

import { handleFileVersionRetention } from "../../../worker/src/handlers/file-version-retention.js";
import { recoverStorageMutations } from "../../../worker/src/handlers/storage-mutation-recovery.js";
import { getWorkerStoragePaths } from "../../../worker/src/storage-maintenance.js";
import {
  createFolder,
  createInstance,
  createOnboardedOwner,
  exists,
  insert,
} from "../plain-sql.test-helper";
import { getStoragePath, getStorageRoot } from "../storage";
import {
  assertThumbnailReadable,
  getStorageMutationStateMap,
  storageReadPredicate,
} from "../storage-read-guard";
import { emptyTrash } from "./clear-trash.test-helper";
import { bytes, seedLargeFolder } from "./large-folder.test-helper";
import { createFilesService } from "./service";

const faults = vi.hoisted(() => ({
  planned: undefined as undefined | (() => Promise<void>),
  boundary: undefined as undefined | ((boundary: string) => Promise<void>),
}));
vi.mock("@staaash/db/storage-mutation-executor", async (importOriginal) => {
  const original =
    await importOriginal<
      typeof import("@staaash/db/storage-mutation-executor")
    >();
  return {
    ...original,
    claimAndExecuteStorageMutation: async (
      input: Parameters<typeof original.claimAndExecuteStorageMutation>[0],
    ) => {
      await faults.planned?.();
      return original.claimAndExecuteStorageMutation({
        ...input,
        executionHook: input.executionHook ?? faults.boundary,
      });
    },
  };
});

const db = getDb();
const service = createFilesService();

beforeAll(() => createInstance());
afterEach(() => {
  faults.boundary = undefined;
  faults.planned = undefined;
});

type Owner = Awaited<ReturnType<typeof createOnboardedOwner>>;

const latestChange = (owner: Owner) =>
  db
    .selectFrom("StorageMutation")
    .selectAll()
    .where("ownerUserId", "=", owner.id)
    .orderBy("createdAt", "desc")
    .orderBy("id", "desc")
    .executeTakeFirstOrThrow();

/** Runs recovery as if the time to try again had come. */
const recover = async (owner: Owner) => {
  await db
    .updateTable("StorageMutation")
    .set({ nextAttemptAt: new Date(0), leaseExpiresAt: new Date(0) })
    .where("ownerUserId", "=", owner.id)
    .where("status", "not in", ["succeeded", "aborted", "recovery_required"])
    .execute();
  await recoverStorageMutations({ storagePaths: getWorkerStoragePaths() });
  return latestChange(owner);
};

const filesOf = (owner: Owner) =>
  db
    .selectFrom("File")
    .select(["id", "storageKey", "trashEntryId", "deletedAt"])
    .where("ownerUserId", "=", owner.id)
    .execute();

const addFile = async (owner: Owner, folderId: string, storageKey: string) => {
  await mkdir(path.dirname(getStoragePath(storageKey)), { recursive: true });
  await writeFile(getStoragePath(storageKey), bytes);
  return insert("File", {
    ownerUserId: owner.id,
    folderId,
    originalName: path.posix.basename(storageKey),
    storageKey,
    mimeType: "text/plain",
    sizeBytes: bytes.length,
  });
};

/** Every file left at or below a path. */
const namesBelow = async (key: string) => {
  const found = await readdir(getStoragePath(key), {
    recursive: true,
    withFileTypes: true,
  }).catch((error) => {
    if (error.code === "ENOENT") return [];
    if (error.code === "ENOTDIR") return [{ name: key, isFile: () => true }];
    throw error;
  });
  return found.filter((entry) => entry.isFile()).map((entry) => entry.name);
};

/** A folder with one file, as `files/<owner>/<name>/known.txt`. */
const seedSmall = async (owner: Owner, name: string) => {
  const folder = await createFolder(owner, owner.rootId, name);
  const key = `files/${owner.id}/${name}`;
  const file = await addFile(owner, folder.id, `${key}/known.txt`);
  return { folder, file, key };
};

it("loses no file wherever a folder change stops", async () => {
  const owner = await createOnboardedOwner();
  const { folder, files } = await seedLargeFolder(owner, "Big", 30, 40);
  const other = await createFolder(owner, owner.rootId, "Other");
  await mkdir(getStoragePath(`files/${owner.id}/Other`), { recursive: true });
  const target = { ...owner.actor, folderId: folder.id };
  const changes = {
    rename: (round: number) =>
      service.renameFolder({ ...target, name: `Name ${round}` }),
    move: () =>
      service.moveFolder({ ...target, destinationFolderId: other.id }),
    moveBack: () =>
      service.moveFolder({ ...target, destinationFolderId: owner.rootId }),
    trash: () => service.trashFolder(target),
    restore: () => service.restoreFolder(target),
  };
  const stoppedAt = new Set<string>();
  for (let stopAt = 1, stopped = true; stopped; stopAt += 1) {
    stopped = false;
    for (const [name, change] of Object.entries(changes)) {
      let step = 0;
      faults.boundary = async (boundary) => {
        step += 1;
        if (step !== stopAt) return;
        stopped = true;
        stoppedAt.add(boundary);
        throw new StorageMutationAbruptInterruptionError(
          boundary as "completed",
        );
      };
      await change(stopAt).catch((error) => {
        if (step < stopAt) throw error;
      });
      faults.boundary = undefined;

      expect(await recover(owner)).toMatchObject({
        status: "succeeded",
        kind: name === "moveBack" ? "folder_move" : `folder_${name}`,
      });
      const rows = await filesOf(owner);
      expect(rows).toHaveLength(files.length);
      const trashed = name === "trash";
      const entries = new Set(rows.map((row) => row.trashEntryId));
      expect(entries.size).toBe(1);
      expect(entries.has(null)).toBe(!trashed);
      expect(rows.every((row) => (row.deletedAt !== null) === trashed)).toBe(
        true,
      );
      const marked = await db
        .selectFrom("Folder")
        .select("trashEntryId")
        .distinct()
        .where((eb) =>
          eb.or([eb("id", "=", folder.id), eb("parentId", "=", folder.id)]),
        )
        .execute();
      expect(marked.map((row) => row.trashEntryId)).toEqual([...entries]);
      const { parentId } = await db
        .selectFrom("Folder")
        .select("parentId")
        .where("id", "=", folder.id)
        .executeTakeFirstOrThrow();
      expect(parentId).toBe(name === "move" ? other.id : owner.rootId);
      for (const { storageKey } of rows)
        expect(await exists(storageKey)).toBe(true);
    }
  }
  expect([...stoppedAt]).toEqual(
    expect.arrayContaining([
      "filesystem_step_applied",
      "metadata_chunk_applied",
      "metadata_committed",
      "completed",
    ]),
  );
}, 120_000);

it("marks every nested folder when it stops between two chunks of them", async () => {
  const owner = await createOnboardedOwner();
  const top = await createFolder(owner, owner.rootId, "Deep");
  await mkdir(getStoragePath(`files/${owner.id}/Deep`), { recursive: true });
  // 50 chains, each 25 folders deep, with ids in no order.
  const folders = Array.from({ length: 50 }, () => {
    let parentId = top.id;
    return Array.from({ length: 25 }, () => {
      const id = randomUUID();
      const folder = { id, ownerUserId: owner.id, name: id, parentId };
      parentId = id;
      return folder;
    });
  }).flat();
  await db.insertInto("Folder").values(folders).execute();
  const target = { ...owner.actor, folderId: top.id };

  for (const change of [
    () => service.trashFolder(target),
    () => service.restoreFolder(target),
  ]) {
    faults.boundary = async (boundary) => {
      if (boundary === "metadata_chunk_applied")
        throw new StorageMutationAbruptInterruptionError(boundary);
    };
    await expect(change()).rejects.toThrow();
    faults.boundary = undefined;
    // The first 100 folders, and the trash entry when there is a new one.
    const stopped = await latestChange(owner);
    expect(stopped.status).toBe("running");
    expect(stopped.metadataOperationsApplied).toBeGreaterThanOrEqual(100);
    expect(stopped.metadataOperationsApplied).toBeLessThan(folders.length);
    expect(await recover(owner)).toMatchObject({ status: "succeeded" });
    const { trashEntryId, deletedAt } = await db
      .selectFrom("Folder")
      .select(["trashEntryId", "deletedAt"])
      .where("id", "=", top.id)
      .executeTakeFirstOrThrow();
    const same = await db
      .selectFrom("Folder")
      .select((eb) => eb.fn.countAll<bigint>().as("count"))
      .where("ownerUserId", "=", owner.id)
      .where("parentId", "is not", null)
      .where("id", "!=", top.id)
      .where("trashEntryId", "is not distinct from", trashEntryId)
      .where("deletedAt", "is not distinct from", deletedAt)
      .executeTakeFirstOrThrow();
    expect(Number(same.count)).toBe(folders.length);
  }
}, 60_000);

it("moves files that arrived after the change was planned", async () => {
  const owner = await createOnboardedOwner();
  const { folder, file, key } = await seedSmall(owner, "Trip");
  const elsewhere = await seedSmall(owner, "Elsewhere");
  await expect(
    service.renameFolder({
      ...owner.actor,
      folderId: folder.id,
      name: "Trip 2026",
      onStorageMutationPrepared: () => {
        throw new Error("The server stopped.");
      },
    }),
  ).rejects.toThrow("The server stopped.");
  const inner = await createFolder(owner, folder.id, "Inner");
  const late = await addFile(owner, inner.id, `${key}/Inner/late.txt`);

  // Nobody opens anything inside until the change is done.
  const closed = await getStorageMutationStateMap("file", [
    file.id,
    late.id,
    elsewhere.file.id,
  ]);
  expect([...closed.keys()].sort()).toEqual([file.id, late.id].sort());
  expect(
    (await getStorageMutationStateMap("folder", [inner.id])).has(inner.id),
  ).toBe(true);
  await expect(
    assertThumbnailReadable({
      ownerUserId: owner.id,
      fileId: late.id,
      derivativeId: null,
    }),
  ).rejects.toThrow();
  const { rows: open } = await sql<{ id: string }>`
    SELECT id FROM "File" WHERE ${storageReadPredicate(owner.id, sql`"File".id`, sql`'file'`)}
      AND "ownerUserId" = ${owner.id}
  `.execute(db);
  expect(open).toEqual([{ id: elsewhere.file.id }]);

  expect(await recover(owner)).toMatchObject({ status: "succeeded" });

  // Work planned with the old path sees that the folder is another one now.
  await expect(
    db
      .selectFrom("Folder")
      .select("storageRevision")
      .where("id", "=", inner.id)
      .executeTakeFirstOrThrow(),
  ).resolves.toEqual({ storageRevision: 1 });
  expect((await filesOf(owner)).map((row) => row.storageKey).sort()).toEqual([
    `files/${owner.id}/Elsewhere/known.txt`,
    `files/${owner.id}/Trip 2026/Inner/late.txt`,
    `files/${owner.id}/Trip 2026/known.txt`,
  ]);
  expect(await exists(`files/${owner.id}/Trip 2026/Inner/late.txt`)).toBe(true);
});

/** The folder left its old place, but the server stopped before noting it. */
const stopAfterDiskMove = async (
  owner: Owner,
  folderId: string,
  afterMove: () => Promise<void> = async () => undefined,
) => {
  faults.boundary = async (boundary) => {
    throw new StorageMutationAbruptInterruptionError(boundary as "completed");
  };
  await service
    .renameFolder({ ...owner.actor, folderId, name: "Moved" })
    .catch(() => undefined);
  faults.boundary = undefined;
  const change = await latestChange(owner);
  await db
    .updateTable("StorageMutationStep")
    .set({ status: "pending", appliedAt: null })
    .where("mutationId", "=", change.id)
    .execute();
  await afterMove();
  return recover(owner);
};

it("goes on after a move that landed just before the server stopped", async () => {
  const owner = await createOnboardedOwner();
  const { folder, file } = await seedSmall(owner, "Work");

  const change = await stopAfterDiskMove(owner, folder.id);

  expect(change.status).toBe("succeeded");
  expect(await filesOf(owner)).toMatchObject([
    { id: file.id, storageKey: `files/${owner.id}/Moved/known.txt` },
  ]);
});

it.each([
  ["keep", "succeeded", "Moved"],
  ["undo", "aborted", "Work"],
] as const)(
  "asks about a strange folder in the new place, and %s settles it",
  async (choice, status, name) => {
    const owner = await createOnboardedOwner();
    const { folder } = await seedSmall(owner, "Work");
    const moved = getStoragePath(`files/${owner.id}/Moved`);
    const change = await stopAfterDiskMove(owner, folder.id, async () => {
      await rename(moved, `${moved} by hand`);
      await mkdir(moved);
      await writeFile(path.join(moved, "strange.txt"), "not ours");
      // The same name is not enough: this is another file.
      await writeFile(path.join(moved, "known.txt"), "not ours either");
    });
    expect(change.status).toBe("recovery_required");
    const filesRoot = getStorageRoot();
    const seen = await refreshStorageReviewInspection({
      mutationId: change.id,
      filesRoot,
    });
    expect(seen).toMatchObject({ group: "changed", auto: null });

    await applyStorageReviewChoice({
      mutationId: change.id,
      choice,
      seen: seen!.seen,
      filesRoot,
      byUserId: owner.id,
    });

    expect((await recover(owner)).status).toBe(status);
    expect(await filesOf(owner)).toMatchObject([
      { storageKey: `files/${owner.id}/${name}/known.txt` },
    ]);
    expect(await exists(`files/${owner.id}/${name}/strange.txt`)).toBe(true);
  },
);

it("takes the folder in the new place when a file blocks the old one", async () => {
  const owner = await createOnboardedOwner();
  const { folder } = await seedSmall(owner, "Work");
  const change = await stopAfterDiskMove(owner, folder.id, async () => {
    await writeFile(getStoragePath(`files/${owner.id}/Work`), "in the way");
    await writeFile(getStoragePath(`files/${owner.id}/Moved/known.txt`), "new");
  });
  expect(change.status).toBe("recovery_required");
  const filesRoot = getStorageRoot();
  const seen = await refreshStorageReviewInspection({
    mutationId: change.id,
    filesRoot,
  });

  await applyStorageReviewChoice({
    mutationId: change.id,
    choice: "finish",
    seen: seen!.seen,
    filesRoot,
    byUserId: owner.id,
  });

  expect((await recover(owner)).status).toBe("succeeded");
  expect(
    await readFile(getStoragePath(`files/${owner.id}/Moved/known.txt`), "utf8"),
  ).toBe("new");
});

it("refuses a folder whose file is stored somewhere else", async () => {
  const owner = await createOnboardedOwner();
  const { folder } = await seedSmall(owner, "Mixed");
  const stray = `files/${owner.id}/stray.txt`;
  await addFile(owner, folder.id, stray);

  await expect(
    service.renameFolder({ ...owner.actor, folderId: folder.id, name: "New" }),
  ).rejects.toThrow("stored outside it");

  expect(await exists(stray)).toBe(true);
  expect(await exists(`files/${owner.id}/Mixed/known.txt`)).toBe(true);
});

it("takes an unknown file along, but never deletes it for good", async () => {
  const owner = await createOnboardedOwner();
  const { folder, key } = await seedSmall(owner, "Album");
  const known = await seedSmall(owner, "Known");
  await writeFile(getStoragePath(`${key}/unknown.txt`), "put there by hand");
  await service.renameFolder({
    ...owner.actor,
    folderId: folder.id,
    name: "Photos",
  });
  expect(await exists(`files/${owner.id}/Photos/unknown.txt`)).toBe(true);
  await service.trashFolder({ ...owner.actor, folderId: folder.id });
  await service.trashFolder({ ...owner.actor, folderId: known.folder.id });

  expect((await emptyTrash(owner.actor)).status).toBe("succeeded");

  // The other folder went; this one waits in the trash and can come back.
  expect(
    await db
      .selectFrom("TrashEntry")
      .select("rootEntityId")
      .where("ownerUserId", "=", owner.id)
      .execute(),
  ).toEqual([{ rootEntityId: folder.id }]);
  await service.restoreFolder({ ...owner.actor, folderId: folder.id });
  expect(
    (await readdir(getStoragePath(`files/${owner.id}/Photos`))).sort(),
  ).toEqual(["known.txt", "unknown.txt"]);

  await rm(getStoragePath(`files/${owner.id}/Photos/unknown.txt`));
  await service.trashFolder({ ...owner.actor, folderId: folder.id });
  await emptyTrash(owner.actor);
  expect(await filesOf(owner)).toEqual([]);
});

it("deletes a trashed folder whose file changed or is gone", async () => {
  const owner = await createOnboardedOwner();
  const { folder, key } = await seedSmall(owner, "Old");
  await addFile(owner, folder.id, `${key}/gone.txt`);
  await service.trashFolder({ ...owner.actor, folderId: folder.id });
  const [first, second] = await filesOf(owner);
  await rm(getStoragePath(first!.storageKey));
  await writeFile(getStoragePath(second!.storageKey), "other bytes");
  expect(await readFile(getStoragePath(second!.storageKey), "utf8")).toBe(
    "other bytes",
  );

  await emptyTrash(owner.actor);

  expect(await filesOf(owner)).toEqual([]);
  expect(await exists(path.posix.dirname(second!.storageKey))).toBe(false);
});

it("deletes no file that arrives while a folder is about to be deleted for good", async () => {
  const owner = await createOnboardedOwner();
  const { folder, file } = await seedSmall(owner, "Old");
  await service.trashFolder({ ...owner.actor, folderId: folder.id });
  const { storageKey } = (await filesOf(owner))[0]!;
  const late = path.posix.join(path.posix.dirname(storageKey), "late.txt");
  faults.planned = () => writeFile(getStoragePath(late), "arrived late");

  // The folder stays in the trash, and nobody has to look into it.
  await expect(emptyTrash(owner.actor)).resolves.toMatchObject({
    status: "succeeded",
    response: { deletedFolderCount: 0, deletedFileCount: 0 },
  });

  expect(await readFile(getStoragePath(late), "utf8")).toBe("arrived late");
  expect(await filesOf(owner)).toMatchObject([{ id: file.id, storageKey }]);
});

/** A preview and an older version, which live outside the folder. */
const keepBeside = async (owner: Owner, fileId: string) => {
  const preview = `derivatives/${owner.id}/${fileId}/thumb-480.jpg`;
  const version = `versions/${owner.id}/${fileId}.txt`;
  for (const key of [preview, version]) {
    await mkdir(path.dirname(getStoragePath(key)), { recursive: true });
    await writeFile(getStoragePath(key), bytes);
  }
  await insert("MediaDerivative", {
    fileId,
    kind: "thumbnail",
    profile: "thumb-480",
    status: "ready",
    storageKey: preview,
    sizeBytes: bytes.length,
  });
  await insert("FileVersion", {
    fileId,
    ownerUserId: owner.id,
    storageKey: version,
    mimeType: "text/plain",
    sizeBytes: bytes.length,
    contentChecksum: "0".repeat(64),
    savedAt: new Date(),
  });
  return [preview, version];
};

/** Checks that nobody opens what is left, and names the folders of it. */
const closedFolders = async (owner: Owner, fileIds: string[]) => {
  const files = await db
    .selectFrom("File")
    .select("id")
    .where("id", "in", fileIds)
    .execute();
  const folders = await db
    .selectFrom("Folder")
    .select(["id", "name"])
    .where("ownerUserId", "=", owner.id)
    .where("name", "in", ["Inner", "Deep"])
    .execute();
  const change = await latestChange(owner);
  if (change.status === "running") {
    for (const [type, rows] of [
      ["file", files],
      ["folder", folders],
    ] as const) {
      const ids = rows.map((row) => row.id);
      expect([...(await getStorageMutationStateMap(type, ids)).keys()]).toEqual(
        expect.arrayContaining(ids),
      );
    }
  }
  return folders.map((folder) => folder.name).join();
};

it("finishes deleting a folder for good wherever it stops", async () => {
  const owner = await createOnboardedOwner();
  const kept = await seedSmall(owner, "Kept");
  const keptBeside = await keepBeside(owner, kept.file.id);
  const stoppedAt = new Set<string>();
  const foldersLeft = new Set<string>();
  for (let stopAt = 1, stopped = true; stopped; stopAt += 1) {
    stopped = false;
    const { folder, file, key } = await seedSmall(owner, `Old ${stopAt}`);
    const inner = await createFolder(owner, folder.id, "Inner");
    const deep = await createFolder(owner, inner.id, "Deep");
    const other = await addFile(owner, deep.id, `${key}/Inner/Deep/b.txt`);
    const beside = [
      ...(await keepBeside(owner, file.id)),
      ...(await keepBeside(owner, other.id)),
    ];
    await service.trashFolder({ ...owner.actor, folderId: folder.id });
    let step = 0;
    faults.boundary = async (boundary) => {
      step += 1;
      if (step !== stopAt) return;
      stopped = true;
      stoppedAt.add(boundary);
      throw new StorageMutationAbruptInterruptionError(boundary as "completed");
    };
    await emptyTrash(owner.actor);
    faults.boundary = undefined;
    if (stopped)
      foldersLeft.add(await closedFolders(owner, [file.id, other.id]));
    for (let tries = 0; tries < 3; tries += 1) await recover(owner);

    expect(
      await db
        .selectFrom("StorageMutation")
        .select(["kind", "status"])
        .where("ownerUserId", "=", owner.id)
        .where("status", "!=", "succeeded")
        .execute(),
    ).toEqual([]);
    expect(await filesOf(owner)).toMatchObject([{ id: kept.file.id }]);
    expect(
      await db
        .selectFrom("Folder")
        .select("name")
        .where("ownerUserId", "=", owner.id)
        .where("isFilesRoot", "=", false)
        .execute(),
    ).toEqual([{ name: "Kept" }]);
    for (const gone of [...beside, `.trash/${owner.id}`, "tmp/quarantine"])
      expect(await namesBelow(gone)).toEqual([]);
    expect(await exists(`derivatives/${owner.id}/${file.id}`)).toBe(false);
  }
  // The deepest folder goes first, so what is left stays linked to the top.
  expect([...foldersLeft]).toContain("Inner");
  for (const key of keptBeside) expect(await exists(key)).toBe(true);
  expect([...stoppedAt]).toEqual(
    expect.arrayContaining([
      "filesystem_step_applied",
      "metadata_chunk_applied",
      "metadata_committed",
      "completed",
    ]),
  );
}, 60_000);

it("lets older versions and their folder be deleted for good at the same moment", async () => {
  for (const first of ["folder", "version"]) {
    const owner = await createOnboardedOwner();
    const { folder, file } = await seedSmall(owner, "Old");
    const [, versionKey] = await keepBeside(owner, file.id);
    const { id: versionId } = await db
      .selectFrom("FileVersion")
      .select("id")
      .where("fileId", "=", file.id)
      .executeTakeFirstOrThrow();
    const deleteVersion = () =>
      service.deleteFileVersion({ ...owner.actor, fileId: file.id, versionId });
    const deleteFolder = async () => {
      await service.trashFolder({ ...owner.actor, folderId: folder.id });
      await emptyTrash(owner.actor);
    };
    // The other one runs from start to end after the first was planned.
    let other: (() => Promise<unknown>) | undefined =
      first === "version" ? deleteFolder : undefined;
    faults.planned = async () => {
      const run = other;
      other = undefined;
      await run?.();
    };
    if (first === "version") await deleteVersion();
    else {
      const old = new Date("2020-01-01");
      await db
        .updateTable("FileVersion")
        .set({ createdAt: old })
        .where("id", "=", versionId)
        .execute();
      await service.trashFolder({ ...owner.actor, folderId: folder.id });
      other = () =>
        handleFileVersionRetention(
          { createdAt: new Date() } as Parameters<
            typeof handleFileVersionRetention
          >[0],
          getWorkerStoragePaths(),
          { signal: AbortSignal.timeout(10_000) },
        );
      await emptyTrash(owner.actor);
    }
    faults.planned = undefined;

    expect(other).toBeUndefined();
    expect(await exists(versionKey!)).toBe(false);
    expect(await filesOf(owner)).toEqual([]);
    expect(
      await db
        .selectFrom("StorageMutation")
        .select(["kind", "status"])
        .where("ownerUserId", "=", owner.id)
        .where("status", "!=", "succeeded")
        .execute(),
    ).toEqual([]);
  }
});

it("never takes a delete for good back once kept bytes are gone", async () => {
  const owner = await createOnboardedOwner();
  const { folder, file } = await seedSmall(owner, "Old");
  const [preview] = await keepBeside(owner, file.id);
  await service.trashFolder({ ...owner.actor, folderId: folder.id });
  await sql`
    CREATE FUNCTION refuse_delete() RETURNS trigger LANGUAGE plpgsql
    AS $$ BEGIN RAISE EXCEPTION 'The database is ill.'; END $$
  `.execute(db);
  await sql`CREATE TRIGGER refuse BEFORE DELETE ON "File" EXECUTE FUNCTION refuse_delete()`.execute(
    db,
  );
  try {
    await emptyTrash(owner.actor);
    for (let tries = 0; tries < 2; tries += 1) await recover(owner);
    expect(await exists(preview!)).toBe(false);
    expect(
      await db
        .selectFrom("StorageMutation")
        .select(["status", "metadataOperationsApplied"])
        .where("ownerUserId", "=", owner.id)
        .where("kind", "=", "folder_purge")
        .executeTakeFirstOrThrow(),
    ).toEqual({
      status: "retrying",
      // Above zero, so the owner can't undo it in the review either.
      metadataOperationsApplied: expect.toSatisfy((count) => count > 0),
    });
  } finally {
    await sql`DROP FUNCTION refuse_delete CASCADE`.execute(db);
  }
  for (let tries = 0; tries < 3; tries += 1) await recover(owner);
  expect(await filesOf(owner)).toEqual([]);
});
