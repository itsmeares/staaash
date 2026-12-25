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
import { getStoragePath, getStorageRoot } from "../storage";
import { startBatchMove } from "./batch-move-request";
import { toBatchMoveOperationResponse } from "./move-operation";
import { countRows } from "../count-rows.test-helper";

const db = getDb();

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

const storagePaths = () => {
  const root = getStorageRoot();
  return {
    filesRoot: root,
    tmpRoot: path.join(root, "tmp"),
    heartbeatPath: path.join(root, "tmp", "worker-heartbeat.json"),
    pendingDeleteRoot: path.join(root, "tmp", "pending-delete"),
    uploadStagingTtlMs: 1,
  };
};

const createOwner = async () => {
  const id = randomUUID();
  const user = await db
    .insertInto("User")
    .values({
      id,
      email: `${id}@moves.test`,
      storageId: id,
      passwordHash: "test-only",
    })
    .returningAll()
    .executeTakeFirstOrThrow();
  const root = await db
    .insertInto("Folder")
    .values({ ownerUserId: id, name: "Files", isFilesRoot: true })
    .returningAll()
    .executeTakeFirstOrThrow();
  await mkdir(getStoragePath(`files/${id}`), { recursive: true });
  return { user, root };
};

const SUBFOLDERS = 49;
const FILES_PER_SUBFOLDER = 50;

const seedLargeFolder = async (ownerUserId: string, rootId: string) => {
  const bytes = Buffer.from("original bytes stay intact");
  const checksum = createHash("sha256").update(bytes).digest("hex");
  const source = await db
    .insertInto("Folder")
    .values({ ownerUserId, name: "Source", parentId: rootId })
    .returningAll()
    .executeTakeFirstOrThrow();
  const target = await db
    .insertInto("Folder")
    .values({ ownerUserId, name: "Target", parentId: rootId })
    .returningAll()
    .executeTakeFirstOrThrow();
  await mkdir(getStoragePath(`files/${ownerUserId}/Target`));
  const subfolders = Array.from({ length: SUBFOLDERS }, (_, index) => ({
    id: randomUUID(),
    ownerUserId,
    name: `part-${index}`,
    parentId: source.id,
  }));
  await db.insertInto("Folder").values(subfolders).execute();
  const files = subfolders.flatMap((folder) =>
    Array.from({ length: FILES_PER_SUBFOLDER }, (_, index) => ({
      id: randomUUID(),
      ownerUserId,
      folderId: folder.id,
      originalName: `${index}.txt`,
      storageKey: `files/${ownerUserId}/Source/${folder.name}/${index}.txt`,
      mimeType: "text/plain",
      sizeBytes: bytes.length,
      contentChecksum: checksum,
    })),
  );
  await db.insertInto("File").values(files).execute();
  for (const folder of subfolders) {
    await mkdir(getStoragePath(`files/${ownerUserId}/Source/${folder.name}`), {
      recursive: true,
    });
  }
  for (let index = 0; index < files.length; index += 200) {
    await Promise.all(
      files
        .slice(index, index + 200)
        .map((file) => writeFile(getStoragePath(file.storageKey), bytes)),
    );
  }
  return { source, target, files, bytes };
};

it("moves a folder with 2,500 items after the worker stops right after claiming it", async () => {
  const { user, root } = await createOwner();
  const { source, target, files, bytes } = await seedLargeFolder(
    user.id,
    root.id,
  );

  const { mutationId } = await startBatchMove({
    access: { lockedOpen: false, browser: true },
    ownerUserId: user.id,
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
  ).toBeGreaterThan(2_500);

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
    { resourceKey: `owner:${user.id}/files/${user.id}/source` },
    { resourceKey: `owner:${user.id}/files/${user.id}/target/source` },
  ]);
  await new Promise((resolve) => setTimeout(resolve, 5));

  await recoverStorageMutations({
    storagePaths: storagePaths(),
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
      files.map((file) => file.id),
    )
    .execute();
  expect(moved).toHaveLength(SUBFOLDERS * FILES_PER_SUBFOLDER);
  for (const file of moved) {
    expect(file.storageKey).toMatch(
      new RegExp(`^files/${user.id}/Target/Source/part-\\d+/\\d+\\.txt$`),
    );
    expect(await readFile(getStoragePath(file.storageKey))).toEqual(bytes);
  }
  await expect(
    access(getStoragePath(`files/${user.id}/Source`)),
  ).rejects.toMatchObject({ code: "ENOENT" });
}, 120_000);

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

it("gives up on a move that can never start and frees its items", async () => {
  const { user, root } = await createOwner();
  const folder = await db
    .insertInto("Folder")
    .values({ ownerUserId: user.id, name: "Stuck", parentId: root.id })
    .returningAll()
    .executeTakeFirstOrThrow();
  const target = await db
    .insertInto("Folder")
    .values({ ownerUserId: user.id, name: "Elsewhere", parentId: root.id })
    .returningAll()
    .executeTakeFirstOrThrow();
  const { mutationId } = await startBatchMove({
    access: { lockedOpen: false, browser: true },
    ownerUserId: user.id,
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
      resourceKeys: [`owner:${user.id}/files/${user.id}/Stuck`],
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
    ownerUserId: user.id,
    idempotencyKey: randomUUID(),
    requestHash: randomUUID(),
    intentJson: {
      version: 1,
      metadataOperations: [],
    } as unknown as JsonValue,
    readStorageKeys: [`files/${user.id}/Stuck/inner`],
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
  const { user } = await createOwner();
  const prepared = await prepareStorageMutation({
    kind: "file_rename",
    ownerUserId: user.id,
    idempotencyKey: randomUUID(),
    requestHash: randomUUID(),
    intentJson: {
      version: 1,
      metadataOperations: [],
    } as unknown as JsonValue,
    readStorageKeys: [`files/${user.id}/report.txt`],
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
  const { user } = await createOwner();
  const resourceKeys = Array.from(
    { length: 5_000 },
    (_, index) => `owner:${user.id}/files/${user.id}/item-${index}`,
  );
  const prepared = await prepareStorageMutation({
    kind: "folder_move",
    ownerUserId: user.id,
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
  const { user, root } = await createOwner();
  const folder = async (name: string) => {
    await mkdir(getStoragePath(`files/${user.id}/${name}`));
    return db
      .insertInto("Folder")
      .values({ ownerUserId: user.id, name, parentId: root.id })
      .returningAll()
      .executeTakeFirstOrThrow();
  };
  const trip = await folder("Trip");
  const target = await folder("Target");
  const lostFile = (folderId: string, storageKey: string) =>
    db
      .insertInto("File")
      .values({
        ownerUserId: user.id,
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
  const inside = await lostFile(trip.id, `files/${user.id}/Trip/inside.txt`);
  const loose = await lostFile(root.id, `files/${user.id}/loose.txt`);

  const { mutationId } = await startBatchMove({
    access: { lockedOpen: false, browser: true },
    ownerUserId: user.id,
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
    storagePaths: storagePaths(),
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
    .where("ownerUserId", "=", user.id)
    .execute();
  expect(keys).toHaveLength(2);
  expect(keys).toEqual(
    expect.arrayContaining([
      {
        id: inside.id,
        storageKey: `files/${user.id}/Target/Trip/inside.txt`,
        storageStatus: "missing",
      },
      {
        id: loose.id,
        storageKey: `files/${user.id}/loose.txt`,
        storageStatus: "missing",
      },
    ]),
  );
});

it("refuses a move claim whose paths changed before its locks were taken", async () => {
  const { user, root } = await createOwner();
  const outer = await db
    .insertInto("Folder")
    .values({ ownerUserId: user.id, name: "Outer", parentId: root.id })
    .returningAll()
    .executeTakeFirstOrThrow();
  const selected = await db
    .insertInto("Folder")
    .values({ ownerUserId: user.id, name: "Selected", parentId: outer.id })
    .returningAll()
    .executeTakeFirstOrThrow();
  const target = await db
    .insertInto("Folder")
    .values({ ownerUserId: user.id, name: "Target", parentId: root.id })
    .returningAll()
    .executeTakeFirstOrThrow();
  const { mutationId } = await startBatchMove({
    access: { lockedOpen: false, browser: true },
    ownerUserId: user.id,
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
    { resourceKey: `owner:${user.id}/files/${user.id}/renamed/selected` },
    { resourceKey: `owner:${user.id}/files/${user.id}/target/selected` },
  ]);
});
