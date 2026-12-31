import { randomUUID } from "node:crypto";
import { access, mkdir, rm } from "node:fs/promises";
import { getDb } from "@staaash/db/client";
import {
  claimStorageMutation,
  prepareStorageMutationParent,
} from "@staaash/db/storage-mutations";
import { beforeAll, expect, it, vi } from "vite-plus/test";
import { recoverStorageMutations } from "../../../worker/src/handlers/storage-mutation-recovery.js";
import { getStoragePath } from "../storage";
import {
  clearTrash,
  startClearTrash,
  toClearTrashOperationResponse,
} from "./clear-trash";
import { emptyTrash } from "./clear-trash.test-helper";
import { createFilesService } from "./service";
import { countRows } from "../count-rows.test-helper";
import {
  createStoredFile,
  createInstance,
  createOwner,
} from "../plain-sql.test-helper";
import { getWorkerStoragePaths } from "../../../worker/src/storage-maintenance.js";

const db = getDb();
const service = createFilesService();

beforeAll(() => createInstance());

const createOwnerWithOld = async () => {
  const owner = await createOwner();
  await mkdir(getStoragePath(`files/${owner.id}/Old`));
  return owner;
};

const runWorkerTrashLane = async () => {
  await recoverStorageMutations({
    kinds: ["clear_trash"],
    storagePaths: getWorkerStoragePaths(),
  });
};

it("empties the trash in the worker and reports progress", async () => {
  const { id, rootId, actor } = await createOwnerWithOld();
  const folder = await db
    .insertInto("Folder")
    .values({ ownerUserId: id, parentId: rootId, name: "Old" })
    .returningAll()
    .executeTakeFirstOrThrow();
  await createStoredFile({ id }, folder.id, "Old/a.txt");
  const loose = await createStoredFile({ id }, rootId, "loose.txt");
  const kept = await createStoredFile({ id }, rootId, "kept.txt");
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
  const { id, rootId, actor } = await createOwnerWithOld();
  const folder = await db
    .insertInto("Folder")
    .values({ ownerUserId: id, parentId: rootId, name: "Old" })
    .returningAll()
    .executeTakeFirstOrThrow();
  const files = [
    await createStoredFile({ id }, folder.id, "Old/a.txt"),
    await createStoredFile({ id }, rootId, "loose.txt"),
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
  const { id } = await createOwnerWithOld();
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
  const { id, rootId, actor } = await createOwnerWithOld();
  const folder = await db
    .insertInto("Folder")
    .values({ ownerUserId: id, parentId: rootId, name: "Old" })
    .returningAll()
    .executeTakeFirstOrThrow();
  await createStoredFile({ id }, folder.id, "Old/a.txt");
  await createStoredFile({ id }, folder.id, "Old/b.txt");
  const loose = await createStoredFile({ id }, rootId, "loose.txt");
  await service.trashFolder({ ...actor, folderId: folder.id });
  await service.trashFile({ ...actor, fileId: loose.id });
  const started = await startClearTrash(actor, randomUUID());
  // The run holds the items' locks, so this is a cleanup that finished first.
  await db
    .updateTable("StorageMutationResource")
    .set({ releasedAt: new Date() })
    .where("mutationId", "=", started.operationId)
    .execute();
  const hold = (values: { requestHash: string; nextAttemptAt: Date | null }) =>
    db
      .updateTable("StorageMutation")
      .set(values)
      .where("id", "=", started.operationId)
      .execute();
  const { requestHash } = await db
    .selectFrom("StorageMutation")
    .select("requestHash")
    .where("id", "=", started.operationId)
    .executeTakeFirstOrThrow();
  await hold({ requestHash: "held", nextAttemptAt: null });
  await emptyTrash(actor);
  await hold({ requestHash: requestHash!, nextAttemptAt: new Date(0) });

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

it("answers a waiting request once the worker is done", async () => {
  const { id, rootId } = await createOwner();
  const actor = { actorUserId: id };
  const file = await createStoredFile({ id }, rootId, "old.txt");
  await service.trashFile({ ...actor, fileId: file.id });

  const answer = clearTrash(actor, randomUUID());
  await vi.waitFor(async () => {
    await runWorkerTrashLane();
    expect(
      await db
        .selectFrom("File")
        .where("id", "=", file.id)
        .select("id")
        .execute(),
    ).toEqual([]);
  });

  await expect(answer).resolves.toMatchObject({
    result: { deletedFolderCount: 0, deletedFileCount: 1 },
  });
});
