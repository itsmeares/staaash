import { createHash, randomUUID } from "node:crypto";
import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { getDb, type JsonValue, sql } from "@staaash/db/client";
import {
  claimStorageMutation,
  prepareStorageMutation,
} from "@staaash/db/storage-mutations";
import { StorageTransactionUnavailableError } from "@staaash/db/storage-transactions";
import { beforeAll, expect, it } from "vite-plus/test";

import { batchMoveClaimResourceKeys } from "../../../worker/src/handlers/storage-mutation-parent-recovery.js";
import { recoverStorageMutations } from "../../../worker/src/handlers/storage-mutation-recovery.js";
import { assertStorageEntityReadable } from "../storage-read-guard";
import { getStoragePath } from "../storage";
import { startBatchMove } from "./batch-move-request";
import { toBatchMoveOperationResponse } from "./move-operation";
import { countRows } from "../count-rows.test-helper";
import { bytes, seedLargeFolder } from "./large-folder.test-helper";
import {
  createFolder,
  createInstance,
  createOwner,
} from "../plain-sql.test-helper";
import { getWorkerStoragePaths } from "../../../worker/src/storage-maintenance.js";

const db = getDb();

beforeAll(() => createInstance());

it("moves a folder with 2,500 items after the worker stops right after claiming it", async () => {
  const owner = await createOwner();
  const userId = owner.id;
  const { folder: source, files } = await seedLargeFolder(owner, "Source", 49);
  const target = await createFolder(owner, owner.rootId, "Target");
  await mkdir(getStoragePath(`files/${userId}/Target`));

  const { mutationId } = await startBatchMove({
    access: { lockedOpen: false, browser: true },
    ownerUserId: userId,
    idempotencyKey: randomUUID(),
    request: {
      destinationFolderId: target.id,
      items: [{ id: source.id, kind: "folder" }],
      source: "direct",
    },
  });
  expect(
    await countRows(
      db
        .selectFrom("StorageMutationEntity")
        .where("mutationId", "=", mutationId),
    ),
  ).toBe(2);
  // The folder waits for its move; what is inside can be used until then.
  await expect(
    assertStorageEntityReadable("folder", source.id),
  ).rejects.toThrow();
  await expect(
    assertStorageEntityReadable("file", files[0]!.id),
  ).resolves.toBeUndefined();
  const lateKey = files[0]!.storageKey.replace("0.txt", "late.txt");
  await writeFile(getStoragePath(lateKey), bytes);
  const late = await db
    .insertInto("File")
    .values({
      ...files[0]!,
      id: randomUUID(),
      originalName: "late.txt",
      storageKey: lateKey,
    })
    .returningAll()
    .executeTakeFirstOrThrow();

  // A worker claims the move and stops before doing any work.
  const parent = await db
    .selectFrom("StorageMutation")
    .selectAll()
    .where("id", "=", mutationId)
    .executeTakeFirstOrThrow();
  const crashed = await claimStorageMutation({
    id: mutationId,
    leaseOwner: "crashed-worker",
    leaseMs: 1,
    resolveResourceKeys: (client) => batchMoveClaimResourceKeys(parent, client),
  });
  expect(crashed?.leaseToken).toBe(1n);
  expect(
    await db
      .selectFrom("StorageMutationResource")
      .select("resourceKey")
      .where("mutationId", "=", mutationId)
      .where("releasedAt", "is", null)
      .orderBy("resourceKey")
      .execute(),
  ).toEqual([
    { resourceKey: `owner:${userId}/files/${userId}/source` },
    { resourceKey: `owner:${userId}/files/${userId}/target/source` },
  ]);
  await new Promise((resolve) => setTimeout(resolve, 5));

  await recoverStorageMutations({
    storagePaths: getWorkerStoragePaths(),
    kinds: ["batch_move"],
  });

  expect(
    await db
      .selectFrom("StorageMutation")
      .select(["status", "attemptCount"])
      .where("id", "=", mutationId)
      .executeTakeFirstOrThrow(),
  ).toEqual({ status: "succeeded", attemptCount: 2 });
  expect(
    await countRows(
      db
        .selectFrom("StorageMutationResource")
        .where("mutationId", "=", mutationId)
        .where("releasedAt", "is", null),
    ),
  ).toBe(0);
  await expect(
    assertStorageEntityReadable("folder", source.id),
  ).resolves.toBeUndefined();
  expect(
    (
      await db
        .selectFrom("Folder")
        .selectAll()
        .where("id", "=", source.id)
        .executeTakeFirstOrThrow()
    ).parentId,
  ).toBe(target.id);
  const moved = await db
    .selectFrom("File")
    .select("storageKey")
    .where(
      "id",
      "in",
      [...files, late].map((file) => file.id),
    )
    .execute();
  expect(moved).toHaveLength(files.length + 1);
  for (const file of moved) {
    expect(file.storageKey).toMatch(
      new RegExp(`^files/${userId}/Target/Source/part-\\d+/(\\d+|late)\\.txt$`),
    );
    expect(await readFile(getStoragePath(file.storageKey))).toEqual(bytes);
  }
  await expect(
    access(getStoragePath(`files/${userId}/Source`)),
  ).rejects.toMatchObject({ code: "ENOENT" });
}, 120_000);

it("leaves a folder whose path would get too long where it is and moves the rest", async () => {
  const owner = await createOwner();
  const target = await createFolder(owner, owner.rootId, "Target");
  const [deep, fine] = [
    await createFolder(owner, owner.rootId, "Deep"),
    await createFolder(owner, owner.rootId, "Fine"),
  ];
  let parent = deep;
  let length = getStoragePath(`files/${owner.id}/Deep`).length;
  // It fits where it is, but not one folder further down.
  while (length < 4_090) {
    const name = "x".repeat(Math.min(200, 4_094 - length));
    parent = await createFolder(owner, parent.id, name);
    length += 1 + name.length;
  }
  for (const name of ["Target", "Deep", "Fine"])
    await mkdir(getStoragePath(`files/${owner.id}/${name}`), {
      recursive: true,
    });
  const { mutationId } = await startBatchMove({
    access: { lockedOpen: false, browser: true },
    ownerUserId: owner.id,
    idempotencyKey: randomUUID(),
    request: {
      destinationFolderId: target.id,
      items: [deep, fine].map(({ id }) => ({ id, kind: "folder" })),
      source: "direct",
    },
  });

  await recoverStorageMutations({
    storagePaths: getWorkerStoragePaths(),
    kinds: ["batch_move"],
  });

  const batch = await db
    .selectFrom("StorageMutation")
    .selectAll()
    .where("id", "=", mutationId)
    .executeTakeFirstOrThrow();
  expect(toBatchMoveOperationResponse(batch)).toMatchObject({
    status: "succeeded",
    response: {
      movedCount: 1,
      results: [
        { id: deep.id, status: "failed", code: "STORAGE_PATH_TOO_LONG" },
        { id: fine.id, status: "moved" },
      ],
    },
  });
  await access(getStoragePath(`files/${owner.id}/Deep`));
  await access(getStoragePath(`files/${owner.id}/Target/Fine`));
  await expect(
    assertStorageEntityReadable("folder", deep.id),
  ).resolves.toBeUndefined();
});

const failClaimsFor = async (mutationId: string) => {
  const suffix = randomUUID().replaceAll("-", "");
  await sql
    .raw(`
    CREATE FUNCTION fail_claim_${suffix}() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF NEW.id = '${mutationId}' AND NEW.status = 'running' THEN
        RAISE EXCEPTION 'claim timed out' USING ERRCODE = '57014';
      END IF;
      RETURN NEW;
    END $$`)
    .execute(db);
  await sql
    .raw(
      `CREATE TRIGGER fail_claim_${suffix} BEFORE UPDATE ON "StorageMutation" FOR EACH ROW EXECUTE FUNCTION fail_claim_${suffix}()`,
    )
    .execute(db);
  return async () => {
    await sql
      .raw(`DROP TRIGGER IF EXISTS fail_claim_${suffix} ON "StorageMutation"`)
      .execute(db);
    await sql.raw(`DROP FUNCTION IF EXISTS fail_claim_${suffix}`).execute(db);
  };
};

it("refuses a folder that holds something the owner still has to review", async () => {
  const owner = await createOwner();
  const outer = await createFolder(owner, owner.rootId, "Outer");
  const inner = await createFolder(owner, outer.id, "Inner");
  const quiet = await createFolder(owner, owner.rootId, "Quiet");
  const target = await createFolder(owner, owner.rootId, "Target");
  for (const name of ["Outer/Inner", "Quiet", "Target"])
    await mkdir(getStoragePath(`files/${owner.id}/${name}`), {
      recursive: true,
    });
  const stopped = await prepareStorageMutation({
    kind: "folder_rename",
    ownerUserId: owner.id,
    intentJson: { version: 1, metadataOperations: [] },
    entities: [
      {
        entityType: "folder",
        entityId: inner.id,
        preRevision: 0,
        postRevision: 1,
      },
    ],
    readStorageKeys: [`files/${owner.id}/Outer/Inner`],
    steps: [],
  });
  await db
    .updateTable("StorageMutation")
    .set({ status: "recovery_required" })
    .where("id", "=", stopped.mutation.id)
    .execute();
  const move = (id: string) =>
    startBatchMove({
      access: { lockedOpen: false, browser: true },
      ownerUserId: owner.id,
      idempotencyKey: randomUUID(),
      request: {
        destinationFolderId: target.id,
        items: [{ id, kind: "folder" }],
        source: "direct",
      },
    });

  await expect(move(outer.id)).rejects.toMatchObject({
    code: "STORAGE_RECOVERY_REQUIRED",
  });
  await expect(move(quiet.id)).resolves.toMatchObject({
    operation: { status: "queued" },
  });
});

it("gives up on a move that can never start and frees its items", async () => {
  const { id: userId, rootId } = await createOwner();
  const folder = await db
    .insertInto("Folder")
    .values({ ownerUserId: userId, name: "Stuck", parentId: rootId })
    .returningAll()
    .executeTakeFirstOrThrow();
  const target = await db
    .insertInto("Folder")
    .values({ ownerUserId: userId, name: "Elsewhere", parentId: rootId })
    .returningAll()
    .executeTakeFirstOrThrow();
  const { mutationId } = await startBatchMove({
    access: { lockedOpen: false, browser: true },
    ownerUserId: userId,
    idempotencyKey: randomUUID(),
    request: {
      destinationFolderId: target.id,
      items: [{ id: folder.id, kind: "folder" }],
      source: "direct",
    },
  });
  const claim = () =>
    claimStorageMutation({
      id: mutationId,
      leaseOwner: "move-worker",
      resourceKeys: [`owner:${userId}/files/${userId}/Stuck`],
    });
  const state = () =>
    db
      .selectFrom("StorageMutation")
      .select(["status", "claimFailureCount", "idempotencyKey"])
      .where("id", "=", mutationId)
      .executeTakeFirstOrThrow();

  // Waiting behind another live mutation is not a failure.
  const holder = await prepareStorageMutation({
    kind: "folder_rename",
    ownerUserId: userId,
    idempotencyKey: randomUUID(),
    requestHash: randomUUID(),
    intentJson: {
      version: 1,
      metadataOperations: [],
    } as unknown as JsonValue,
    readStorageKeys: [`files/${userId}/Stuck/inner`],
    steps: [],
  });
  await expect(claim()).rejects.toMatchObject({
    code: "STORAGE_MUTATION_IN_PROGRESS",
  });
  expect((await state()).claimFailureCount).toBe(0);
  await db
    .deleteFrom("StorageMutation")
    .where("id", "=", holder.mutation.id)
    .returning("id")
    .executeTakeFirstOrThrow();

  const restore = await failClaimsFor(mutationId);
  try {
    for (let attempt = 0; attempt < 10; attempt++) {
      await expect(claim()).rejects.toBeInstanceOf(
        StorageTransactionUnavailableError,
      );
    }
    // Ten quick failures on a fresh move are not enough to give up.
    expect(await state()).toMatchObject({
      status: "prepared",
      claimFailureCount: 10,
    });
    await db
      .updateTable("StorageMutation")
      .set({ createdAt: new Date(Date.now() - 6 * 60_000) })
      .where("id", "=", mutationId)
      .returning("id")
      .executeTakeFirstOrThrow();
    await expect(claim()).rejects.toBeInstanceOf(
      StorageTransactionUnavailableError,
    );
  } finally {
    await restore();
  }

  const aborted = await db
    .selectFrom("StorageMutation")
    .selectAll()
    .where("id", "=", mutationId)
    .executeTakeFirstOrThrow();
  expect(aborted).toMatchObject({ status: "aborted", idempotencyKey: null });
  expect(aborted.lastError).toContain("claim timed out");
  await expect(
    assertStorageEntityReadable("folder", folder.id),
  ).resolves.toBeUndefined();
  expect(toBatchMoveOperationResponse(aborted)).toMatchObject({
    status: "succeeded",
    response: {
      movedCount: 0,
      failedCount: 1,
      results: [
        {
          id: folder.id,
          kind: "folder",
          status: "failed",
          code: "STORAGE_MUTATION_ABORTED",
          retryable: true,
        },
      ],
    },
  });
});

it("releases the locks of a user action that gives up before it starts", async () => {
  const { id: userId } = await createOwner();
  const prepared = await prepareStorageMutation({
    kind: "file_rename",
    ownerUserId: userId,
    idempotencyKey: randomUUID(),
    requestHash: randomUUID(),
    intentJson: {
      version: 1,
      metadataOperations: [],
    } as unknown as JsonValue,
    readStorageKeys: [`files/${userId}/report.txt`],
    steps: [],
  });
  const mutationId = prepared.mutation.id;
  expect(
    await countRows(
      db
        .selectFrom("StorageMutationResource")
        .where("mutationId", "=", mutationId)
        .where("releasedAt", "is", null),
    ),
  ).toBe(1);
  await db
    .updateTable("StorageMutation")
    .set({ createdAt: new Date(Date.now() - 6 * 60_000), claimFailureCount: 9 })
    .where("id", "=", mutationId)
    .returning("id")
    .executeTakeFirstOrThrow();

  const restore = await failClaimsFor(mutationId);
  try {
    await expect(
      claimStorageMutation({ id: mutationId, leaseOwner: "request" }),
    ).rejects.toBeInstanceOf(StorageTransactionUnavailableError);
  } finally {
    await restore();
  }

  expect(
    await db
      .selectFrom("StorageMutation")
      .select("status")
      .where("id", "=", mutationId)
      .executeTakeFirstOrThrow(),
  ).toEqual({ status: "aborted" });
  expect(
    await countRows(
      db
        .selectFrom("StorageMutationResource")
        .where("mutationId", "=", mutationId)
        .where("releasedAt", "is", null),
    ),
  ).toBe(0);
});

it("claims thousands of locks inside one storage transaction", async () => {
  const { id: userId } = await createOwner();
  const resourceKeys = Array.from(
    { length: 5_000 },
    (_, index) => `owner:${userId}/files/${userId}/item-${index}`,
  );
  const prepared = await prepareStorageMutation({
    kind: "folder_move",
    ownerUserId: userId,
    idempotencyKey: randomUUID(),
    requestHash: randomUUID(),
    intentJson: {
      version: 1,
      metadataOperations: [],
    } as unknown as JsonValue,
    resourceKeys: [],
    steps: [],
  });

  const claimed = await claimStorageMutation({
    id: prepared.mutation.id,
    leaseOwner: "move-worker",
    resourceKeys,
  });

  expect(claimed?.leaseToken).toBe(1n);
  expect(
    await countRows(
      db
        .selectFrom("StorageMutationResource")
        .where("mutationId", "=", prepared.mutation.id)
        .where("releasedAt", "is", null)
        .where("fenceToken", "=", 1n),
    ),
  ).toBe(5_000);
});

it("moves a folder that holds a lost file, and says why the file alone stays", async () => {
  const { id: userId, rootId } = await createOwner();
  const folder = async (name: string) => {
    await mkdir(getStoragePath(`files/${userId}/${name}`));
    return db
      .insertInto("Folder")
      .values({ ownerUserId: userId, name, parentId: rootId })
      .returningAll()
      .executeTakeFirstOrThrow();
  };
  const trip = await folder("Trip");
  const target = await folder("Target");
  const lostFile = (folderId: string, storageKey: string) =>
    db
      .insertInto("File")
      .values({
        ownerUserId: userId,
        folderId,
        originalName: path.basename(storageKey),
        storageKey,
        mimeType: "text/plain",
        sizeBytes: 4,
        contentChecksum: createHash("sha256").update("lost").digest("hex"),
        storageStatus: "missing",
      })
      .returningAll()
      .executeTakeFirstOrThrow();
  const inside = await lostFile(trip.id, `files/${userId}/Trip/inside.txt`);
  const loose = await lostFile(rootId, `files/${userId}/loose.txt`);

  const { mutationId } = await startBatchMove({
    access: { lockedOpen: false, browser: true },
    ownerUserId: userId,
    idempotencyKey: randomUUID(),
    request: {
      destinationFolderId: target.id,
      items: [
        { id: trip.id, kind: "folder" },
        { id: loose.id, kind: "file" },
      ],
      source: "direct",
    },
  });
  await recoverStorageMutations({
    storagePaths: getWorkerStoragePaths(),
    kinds: ["batch_move"],
  });

  const move = await db
    .selectFrom("StorageMutation")
    .selectAll()
    .where("id", "=", mutationId)
    .executeTakeFirstOrThrow();
  expect(toBatchMoveOperationResponse(move)).toMatchObject({
    status: "succeeded",
    response: {
      movedCount: 1,
      failedCount: 1,
      results: [
        { id: trip.id, status: "moved" },
        { id: loose.id, status: "failed", code: "FILE_CONTENT_MISSING" },
      ],
    },
  });
  expect(
    await db
      .selectFrom("RecentFolder")
      .select("lastAction")
      .where("folderId", "=", trip.id)
      .executeTakeFirst(),
  ).toEqual({ lastAction: "moved" });
  const keys = await db
    .selectFrom("File")
    .select(["id", "storageKey", "storageStatus"])
    .where("ownerUserId", "=", userId)
    .execute();
  expect(keys).toHaveLength(2);
  expect(keys).toEqual(
    expect.arrayContaining([
      {
        id: inside.id,
        storageKey: `files/${userId}/Target/Trip/inside.txt`,
        storageStatus: "missing",
      },
      {
        id: loose.id,
        storageKey: `files/${userId}/loose.txt`,
        storageStatus: "missing",
      },
    ]),
  );
});

it("refuses a move claim whose paths changed before its locks were taken", async () => {
  const { id: userId, rootId } = await createOwner();
  const outer = await db
    .insertInto("Folder")
    .values({ ownerUserId: userId, name: "Outer", parentId: rootId })
    .returningAll()
    .executeTakeFirstOrThrow();
  const selected = await db
    .insertInto("Folder")
    .values({ ownerUserId: userId, name: "Selected", parentId: outer.id })
    .returningAll()
    .executeTakeFirstOrThrow();
  const target = await db
    .insertInto("Folder")
    .values({ ownerUserId: userId, name: "Target", parentId: rootId })
    .returningAll()
    .executeTakeFirstOrThrow();
  const { mutationId } = await startBatchMove({
    access: { lockedOpen: false, browser: true },
    ownerUserId: userId,
    idempotencyKey: randomUUID(),
    request: {
      destinationFolderId: target.id,
      items: [{ id: selected.id, kind: "folder" }],
      source: "direct",
    },
  });
  const parent = await db
    .selectFrom("StorageMutation")
    .selectAll()
    .where("id", "=", mutationId)
    .executeTakeFirstOrThrow();
  let renamed = false;

  // An unselected parent is renamed after the paths were read.
  await expect(
    claimStorageMutation({
      id: mutationId,
      leaseOwner: "move-worker",
      resolveResourceKeys: async (client) => {
        const keys = await batchMoveClaimResourceKeys(parent, client);
        if (!renamed) {
          renamed = true;
          await db
            .updateTable("Folder")
            .set({ name: "Renamed" })
            .where("id", "=", outer.id)
            .returning("id")
            .executeTakeFirstOrThrow();
        }
        return keys;
      },
    }),
  ).resolves.toBeNull();
  expect(
    await countRows(
      db
        .selectFrom("StorageMutationResource")
        .where("mutationId", "=", mutationId),
    ),
  ).toBe(0);

  const claimed = await claimStorageMutation({
    id: mutationId,
    leaseOwner: "move-worker",
    resolveResourceKeys: (client) => batchMoveClaimResourceKeys(parent, client),
  });
  expect(claimed?.leaseToken).toBe(1n);
  expect(
    await db
      .selectFrom("StorageMutationResource")
      .select("resourceKey")
      .where("mutationId", "=", mutationId)
      .where("releasedAt", "is", null)
      .orderBy("resourceKey")
      .execute(),
  ).toEqual([
    { resourceKey: `owner:${userId}/files/${userId}/renamed/selected` },
    { resourceKey: `owner:${userId}/files/${userId}/target/selected` },
  ]);
});
