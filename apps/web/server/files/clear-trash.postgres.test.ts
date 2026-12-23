import { createHash, randomUUID } from "node:crypto";
import { access, mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { getDb } from "@staaash/db/client";
import {
  claimStorageMutation,
  prepareStorageMutationParent,
} from "@staaash/db/storage-mutations";
import { beforeAll, expect, it } from "vite-plus/test";
import { recoverStorageMutations } from "../../../worker/src/handlers/storage-mutation-recovery.js";
import { getStoragePath, getStorageRoot } from "../storage";
import { startClearTrash, toClearTrashOperationResponse } from "./clear-trash";
import { createFilesService } from "./service";
import { countRows } from "../count-rows.test-helper";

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

const createOwner = async () => {
  const id = randomUUID();
  await db
    .insertInto("User")
    .values({
      id,
      email: `${id}@clear-trash.test`,
      storageId: id,
      passwordHash: "test-only",
    })
    .execute();
  const root = await db
    .insertInto("Folder")
    .values({ ownerUserId: id, name: "Files", isFilesRoot: true })
    .returningAll()
    .executeTakeFirstOrThrow();
  await mkdir(getStoragePath(`files/${id}/Old`), { recursive: true });
  return { id, root, actor: { actorUserId: id, actorRole: "member" as const } };
};

const createStoredFile = async (
  ownerUserId: string,
  folderId: string,
  storageKey: string,
) => {
  const bytes = Buffer.from(`bytes of ${storageKey}`);
  await writeFile(getStoragePath(storageKey), bytes);
  return db
    .insertInto("File")
    .values({
      ownerUserId,
      folderId,
      originalName: path.basename(storageKey),
      storageKey,
      mimeType: "text/plain",
      sizeBytes: bytes.length,
      contentChecksum: createHash("sha256").update(bytes).digest("hex"),
    })
    .returningAll()
    .executeTakeFirstOrThrow();
};

const runWorkerTrashLane = async () => {
  const storageRoot = getStorageRoot();
  await recoverStorageMutations({
    kinds: ["clear_trash"],
    storagePaths: {
      filesRoot: storageRoot,
      tmpRoot: path.join(storageRoot, "tmp"),
      heartbeatPath: path.join(storageRoot, "tmp", "worker-heartbeat.json"),
      pendingDeleteRoot: path.join(storageRoot, "tmp", "pending-delete"),
      uploadStagingTtlMs: 1,
    },
  });
};

it("empties the trash in the worker and reports progress", async () => {
  const { id, root, actor } = await createOwner();
  const folder = await db
    .insertInto("Folder")
    .values({ ownerUserId: id, parentId: root.id, name: "Old" })
    .returningAll()
    .executeTakeFirstOrThrow();
  await createStoredFile(id, folder.id, `files/${id}/Old/a.txt`);
  const loose = await createStoredFile(id, root.id, `files/${id}/loose.txt`);
  const kept = await createStoredFile(id, root.id, `files/${id}/kept.txt`);
  await service.trashFolder({ ...actor, folderId: folder.id });
  await service.trashFile({ ...actor, fileId: loose.id });

  const started = await startClearTrash(actor, randomUUID());
  expect(started).toMatchObject({
    status: "queued",
    totalCount: 2,
    doneCount: 0,
  });
  // Pressing Empty trash again follows the run instead of waiting on its locks.
  await expect(startClearTrash(actor, randomUUID())).resolves.toMatchObject({
    operationId: started.operationId,
  });

  await runWorkerTrashLane();

  const parent = await db
    .selectFrom("StorageMutation")
    .selectAll()
    .where("id", "=", started.operationId)
    .executeTakeFirstOrThrow();
  expect(toClearTrashOperationResponse(parent)).toEqual({
    operationId: started.operationId,
    status: "succeeded",
    totalCount: 2,
    doneCount: 2,
    response: { deletedFolderCount: 1, deletedFileCount: 2 },
  });
  expect(
    await countRows(
      db
        .selectFrom("File")
        .where("ownerUserId", "=", id)
        .where("deletedAt", "is not", null),
    ),
  ).toBe(0);
  await expect(
    db
      .selectFrom("Folder")
      .selectAll()
      .where("id", "=", folder.id)
      .executeTakeFirst(),
  ).resolves.toBeUndefined();
  await expect(
    access(getStoragePath(kept.storageKey)),
  ).resolves.toBeUndefined();
  // A finished run no longer captures new presses.
  await expect(startClearTrash(actor, randomUUID())).resolves.not.toMatchObject(
    { operationId: started.operationId },
  );
});

it("empties lost files out of the trash, alone and in a folder", async () => {
  const { id, root, actor } = await createOwner();
  const folder = await db
    .insertInto("Folder")
    .values({ ownerUserId: id, parentId: root.id, name: "Old" })
    .returningAll()
    .executeTakeFirstOrThrow();
  const files = [
    await createStoredFile(id, folder.id, `files/${id}/Old/a.txt`),
    await createStoredFile(id, root.id, `files/${id}/loose.txt`),
  ];
  for (const file of files) await rm(getStoragePath(file.storageKey));
  await db
    .updateTable("File")
    .set({ storageStatus: "missing" })
    .where("ownerUserId", "=", id)
    .execute();
  await service.trashFolder({ ...actor, folderId: folder.id });
  await service.trashFile({ ...actor, fileId: files[1]!.id });

  const { operationId } = await startClearTrash(actor, randomUUID());
  await runWorkerTrashLane();

  expect(
    toClearTrashOperationResponse(
      await db
        .selectFrom("StorageMutation")
        .selectAll()
        .where("id", "=", operationId)
        .executeTakeFirstOrThrow(),
    ),
  ).toMatchObject({ status: "succeeded", doneCount: 2 });
  expect(
    await countRows(db.selectFrom("File").where("ownerUserId", "=", id)),
  ).toBe(0);
});

it("leaves Empty trash to the request that runs it itself", async () => {
  const { id } = await createOwner();
  const { mutation } = await prepareStorageMutationParent({
    kind: "clear_trash",
    ownerUserId: id,
    idempotencyKey: randomUUID(),
    requestHash: randomUUID(),
    intentJson: { version: 1, orderedItems: [] },
  });
  await runWorkerTrashLane();
  await expect(
    claimStorageMutation({ id: mutation.id, leaseOwner: "request" }),
  ).resolves.toMatchObject({ status: "running" });
});

it("counts finished items while the run is under way", () => {
  expect(
    toClearTrashOperationResponse({
      id: "run",
      status: "running",
      intentJson: { orderedItems: [{}, {}, {}] },
      resultJson: { children: [{ ordinal: 0 }] },
    }),
  ).toEqual({
    operationId: "run",
    status: "running",
    totalCount: 3,
    doneCount: 1,
  });
});

it("counts items another cleanup deleted before the worker got to them", async () => {
  const { id, root, actor } = await createOwner();
  const folder = await db
    .insertInto("Folder")
    .values({ ownerUserId: id, parentId: root.id, name: "Old" })
    .returningAll()
    .executeTakeFirstOrThrow();
  await createStoredFile(id, folder.id, `files/${id}/Old/a.txt`);
  await createStoredFile(id, folder.id, `files/${id}/Old/b.txt`);
  const loose = await createStoredFile(id, root.id, `files/${id}/loose.txt`);
  await service.trashFolder({ ...actor, folderId: folder.id });
  await service.trashFile({ ...actor, fileId: loose.id });
  const started = await startClearTrash(actor, randomUUID());
  // The run holds the items' locks, so this is a cleanup that finished first.
  await db
    .updateTable("StorageMutationResource")
    .set({ releasedAt: new Date() })
    .where("mutationId", "=", started.operationId)
    .execute();
  await service.clearTrash(actor);

  await runWorkerTrashLane();

  expect(
    toClearTrashOperationResponse(
      await db
        .selectFrom("StorageMutation")
        .selectAll()
        .where("id", "=", started.operationId)
        .executeTakeFirstOrThrow(),
    ),
  ).toMatchObject({
    status: "succeeded",
    response: { deletedFolderCount: 1, deletedFileCount: 3 },
  });
});
