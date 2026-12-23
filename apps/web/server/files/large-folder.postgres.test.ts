import { createHash, randomUUID } from "node:crypto";
import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { Client } from "pg";
import { getDb, type JsonValue, sql, toJson } from "@staaash/db/client";
import { findStoredMediaDerivatives } from "@staaash/db/media-derivatives";
import {
  calculateTreeManifestDigest,
  claimAndExecuteStorageMutation,
  executeClaimedStorageMutation,
  StorageMutationAbruptInterruptionError,
} from "@staaash/db/storage-mutation-executor";
import {
  applyStorageMutationIntentMetadata,
  claimStorageMutation,
  discardStalePreparingStorageMutations,
  prepareStorageMutation,
  STORAGE_MUTATION_CHUNK_SIZE,
  StorageMutationConflictError,
  type StorageMetadataOperation,
} from "@staaash/db/storage-mutations";
import { beforeAll, expect, inject, it, vi } from "vite-plus/test";

import { recoverStorageMutations } from "../../../worker/src/handlers/storage-mutation-recovery.js";
import { assertStorageEntityReadable } from "../storage-read-guard";
import { getStoragePath, getStorageRoot } from "../storage";
import { startClearTrash } from "./clear-trash";
import {
  countFolderTreeItems,
  readFolderOperation,
  startFolderOperation,
} from "./folder-operation";
import { createFilesService } from "./service";
import { authService } from "../auth/service";
import { SESSION_COOKIE_NAME } from "../auth/session";
import { app } from "../http/app";
import { countRows } from "../count-rows.test-helper";

const faults = vi.hoisted(() => ({
  boundary: undefined as undefined | ((boundary: string) => Promise<void>),
}));
vi.mock("@staaash/db/storage-mutation-executor", async (importOriginal) => {
  const original =
    await importOriginal<
      typeof import("@staaash/db/storage-mutation-executor")
    >();
  return {
    ...original,
    claimAndExecuteStorageMutation: (
      input: Parameters<typeof original.claimAndExecuteStorageMutation>[0],
    ) =>
      original.claimAndExecuteStorageMutation({
        ...input,
        executionHook: input.executionHook ?? faults.boundary,
      }),
  };
});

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
  await db
    .insertInto("User")
    .values({
      id,
      email: `${id}@large-folder.test`,
      storageId: id,
      passwordHash: "test-only",
    })
    .execute();

  await db
    .insertInto("UserPreference")
    .values({ userId: id, onboardingCompletedAt: new Date() })
    .execute();
  const root = await db
    .insertInto("Folder")
    .values({ ownerUserId: id, name: "Files", isFilesRoot: true })
    .returningAll()
    .executeTakeFirstOrThrow();
  await mkdir(getStoragePath(`files/${id}`), { recursive: true });
  return { id, root, actor: { actorUserId: id, actorRole: "member" as const } };
};

const SUBFOLDERS = 30;
const FILES_PER_SUBFOLDER = 50;
const bytes = Buffer.from("bytes that must survive");

// 1,531 items: more than one chunk of journal rows.
const seedLargeFolder = async (
  ownerUserId: string,
  rootId: string,
  filesPerSubfolder = FILES_PER_SUBFOLDER,
) => {
  const checksum = createHash("sha256").update(bytes).digest("hex");
  const folder = await db
    .insertInto("Folder")
    .values({ ownerUserId, name: "Big", parentId: rootId })
    .returningAll()
    .executeTakeFirstOrThrow();
  const subfolders = Array.from({ length: SUBFOLDERS }, (_, index) => ({
    id: randomUUID(),
    ownerUserId,
    name: `part-${index}`,
    parentId: folder.id,
  }));
  await db.insertInto("Folder").values(subfolders).execute();
  const files = subfolders.flatMap((subfolder) =>
    Array.from({ length: filesPerSubfolder }, (_, index) => ({
      id: randomUUID(),
      ownerUserId,
      folderId: subfolder.id,
      originalName: `${index}.txt`,
      storageKey: `files/${ownerUserId}/Big/${subfolder.name}/${index}.txt`,
      mimeType: "text/plain",
      sizeBytes: bytes.length,
      contentChecksum: checksum,
    })),
  );
  await db.insertInto("File").values(files).execute();
  for (const subfolder of subfolders) {
    await mkdir(getStoragePath(`files/${ownerUserId}/Big/${subfolder.name}`), {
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
  return { folder, subfolders, files };
};

const exists = (storageKey: string) =>
  access(getStoragePath(storageKey)).then(
    () => true,
    () => false,
  );

const changesOf = (mutationId: string) =>
  db
    .selectFrom("StorageChange")
    .select(["kind", "itemType", "itemId"])
    .where("mutationId", "=", mutationId)
    .execute();

const latestMutation = (ownerUserId: string, kind: string) =>
  db
    .selectFrom("StorageMutation")
    .selectAll()
    .where("ownerUserId", "=", ownerUserId)
    .where("kind", "=", kind)
    .orderBy("createdAt", "desc")
    .executeTakeFirstOrThrow();

it("trashes, restores, renames and deletes a folder of 1,531 items a chunk at a time", async () => {
  const { id, root, actor } = await createOwner();
  const { folder, files } = await seedLargeFolder(id, root.id);
  const sample = files[files.length - 1]!;

  await service.trashFolder({ ...actor, folderId: folder.id });
  const trash = await latestMutation(id, "folder_trash");
  expect(trash).toMatchObject({ status: "succeeded" });
  // Every descendant was committed in chunks before the root folder.
  expect(trash.metadataOperationsApplied).toBe(1 + SUBFOLDERS + files.length);
  expect(await changesOf(trash.id)).toEqual([
    { kind: "trashed", itemType: "folder", itemId: folder.id },
  ]);
  const trashed = await db
    .selectFrom("File")
    .selectAll()
    .where("id", "=", sample.id)
    .executeTakeFirstOrThrow();
  expect(trashed.deletedAt).not.toBeNull();
  expect(await exists(sample.storageKey)).toBe(false);
  expect(await readFile(getStoragePath(trashed.storageKey))).toEqual(bytes);
  expect(
    (
      await sql<{ count: bigint }>`
      SELECT count(*) FROM "StorageMutationEntity"
      WHERE "mutationId" = ${trash.id}
        AND ("beforeJson" <> 'null'::jsonb OR "afterJson" <> 'null'::jsonb)`.execute(
        db,
      )
    ).rows,
  ).toEqual([{ count: 0n }]);
  expect(
    await countRows(
      db
        .selectFrom("StorageMutationOperation")
        .where("mutationId", "=", trash.id),
    ),
  ).toBe(0);

  await service.restoreFolder({ ...actor, folderId: folder.id });
  const restore = await latestMutation(id, "folder_restore");
  expect(restore.status).toBe("succeeded");
  expect(await changesOf(restore.id)).toEqual([
    { kind: "restored", itemType: "folder", itemId: folder.id },
  ]);
  expect(
    await countRows(
      db
        .selectFrom("File")
        .where("ownerUserId", "=", id)
        .where("deletedAt", "is", null),
    ),
  ).toBe(files.length);
  expect(await readFile(getStoragePath(sample.storageKey))).toEqual(bytes);

  await service.renameFolder({ ...actor, folderId: folder.id, name: "Bigger" });
  const rename = await latestMutation(id, "folder_rename");
  expect(rename.status).toBe("succeeded");
  expect(await changesOf(rename.id)).toEqual([
    { kind: "moved", itemType: "folder", itemId: folder.id },
  ]);
  const renamedKey = sample.storageKey.replace("/Big/", "/Bigger/");
  expect(
    (
      await db
        .selectFrom("File")
        .selectAll()
        .where("id", "=", sample.id)
        .executeTakeFirstOrThrow()
    ).storageKey,
  ).toBe(renamedKey);
  expect(await readFile(getStoragePath(renamedKey))).toEqual(bytes);

  await service.trashFolder({ ...actor, folderId: folder.id });
  const trashRoot = (
    await db
      .selectFrom("TrashEntry")
      .selectAll()
      .where("rootEntityId", "=", folder.id)
      .executeTakeFirstOrThrow()
  ).storageRootKey!;
  await service.clearTrash(actor);
  const purge = await latestMutation(id, "folder_purge");
  expect(purge.status).toBe("succeeded");
  expect(await changesOf(purge.id)).toEqual([
    { kind: "deleted", itemType: "folder", itemId: folder.id },
  ]);
  expect(
    await countRows(db.selectFrom("File").where("ownerUserId", "=", id)),
  ).toBe(0);
  expect(
    await countRows(db.selectFrom("Folder").where("ownerUserId", "=", id)),
  ).toBe(1);
  expect(await exists(trashRoot)).toBe(false);
}, 120_000);

it("empties a trashed folder of 1,531 items in the worker", async () => {
  const { id, root, actor } = await createOwner();
  const { folder } = await seedLargeFolder(id, root.id);
  await service.trashFolder({ ...actor, folderId: folder.id });

  await startClearTrash(actor, randomUUID());
  await recoverStorageMutations({
    kinds: ["clear_trash"],
    storagePaths: storagePaths(),
  });

  const purge = await latestMutation(id, "folder_purge");
  expect(purge.status).toBe("succeeded");
  expect(purge.metadataOperationsApplied).toBeGreaterThan(
    STORAGE_MUTATION_CHUNK_SIZE,
  );
  expect(await changesOf(purge.id)).toEqual([
    { kind: "deleted", itemType: "folder", itemId: folder.id },
  ]);
  expect(
    await countRows(db.selectFrom("File").where("ownerUserId", "=", id)),
  ).toBe(0);
}, 120_000);

// A rename journaled by hand, so the test can stop it between chunks.
const prepareLargeRename = async (
  ownerUserId: string,
  rootId: string,
  filesPerSubfolder = FILES_PER_SUBFOLDER,
) => {
  const { folder, subfolders, files } = await seedLargeFolder(
    ownerUserId,
    rootId,
    filesPerSubfolder,
  );
  const sourceKey = `files/${ownerUserId}/Big`;
  const targetKey = `files/${ownerUserId}/Renamed`;
  const operations: StorageMetadataOperation[] = [
    ...files.map((file) => ({
      action: "update" as const,
      entityType: "file" as const,
      entityId: file.id,
      preRevision: 0,
      data: { storageKey: file.storageKey.replace(sourceKey, targetKey) },
    })),
    ...subfolders.map((subfolder) => ({
      action: "update" as const,
      entityType: "folder" as const,
      entityId: subfolder.id,
      preRevision: 0,
      data: {},
    })),
    {
      action: "update",
      entityType: "folder",
      entityId: folder.id,
      preRevision: 0,
      data: { name: "Renamed" },
    },
  ];
  const { mutation } = await prepareStorageMutation({
    kind: "folder_rename",
    ownerUserId,
    intentJson: {
      version: 1,
      metadataOperations: operations,
      bulkOperationsEnd: operations.length - 1,
    },
    steps: [
      {
        action: "rename",
        sourceKey,
        targetKey,
        expectedNodeType: "directory",
        treeManifestDigest: await calculateTreeManifestDigest(
          getStoragePath(sourceKey),
        ),
      },
    ],
    entities: operations.flatMap((operation) =>
      operation.action === "update"
        ? [
            {
              entityType: operation.entityType,
              entityId: operation.entityId,
              preRevision: 0,
              postRevision: 1,
            },
          ]
        : [],
    ),
  });
  return { mutation, folder, files, targetKey };
};

it("only finishes forward once a chunk has landed, and recovery completes it", async () => {
  const { id, root } = await createOwner();
  const { mutation, folder, files, targetKey } = await prepareLargeRename(
    id,
    root.id,
  );
  const sample = files[0]!;
  const movedKey = sample.storageKey.replace("/Big/", "/Renamed/");

  await expect(
    claimAndExecuteStorageMutation({
      mutationId: mutation.id,
      filesRoot: getStorageRoot(),
      leaseOwner: "crashed",
      commitMetadata: (tx) =>
        applyStorageMutationIntentMetadata(tx, mutation.intentJson),
      executionHook: async (boundary) => {
        if (boundary === "metadata_chunk_applied") {
          throw new StorageMutationAbruptInterruptionError(boundary);
        }
      },
    }),
  ).rejects.toBeInstanceOf(StorageMutationAbruptInterruptionError);
  const stopped = await db
    .selectFrom("StorageMutation")
    .selectAll()
    .where("id", "=", mutation.id)
    .executeTakeFirstOrThrow();
  expect(stopped).toMatchObject({
    status: "running",
    metadataCommittedAt: null,
    metadataOperationsApplied: STORAGE_MUTATION_CHUNK_SIZE,
  });
  // The items' operations wait as rows; the plan keeps only the folder's own.
  expect(stopped.intentJson).toMatchObject({ bulkOperationCount: 1530 });
  expect(
    (stopped.intentJson as { metadataOperations: unknown[] })
      .metadataOperations,
  ).toHaveLength(1);
  expect(
    await countRows(
      db
        .selectFrom("StorageMutationOperation")
        .where("mutationId", "=", mutation.id),
    ),
  ).toBe(1530);
  // Half the rows already point at the new path; nobody can read them yet.
  expect(
    (
      await db
        .selectFrom("File")
        .selectAll()
        .where("id", "=", sample.id)
        .executeTakeFirstOrThrow()
    ).storageKey,
  ).toBe(movedKey);
  await expect(
    assertStorageEntityReadable("file", sample.id),
  ).rejects.toThrow();
  await expect(
    assertStorageEntityReadable("folder", folder.id),
  ).rejects.toThrow();

  const { sessionToken } = await authService.createSession(id, {});
  const headers = { cookie: `${SESSION_COOKIE_NAME}=${sessionToken}` };
  for (const folderId of [folder.id, root.id]) {
    const response = await app.request(
      `/api/sync/snapshot?folderId=${folderId}&limit=1&cursor=file:a`,
      { headers },
    );
    expect(response.status).toBe(503);
    expect(response.headers.get("X-Storage-Mutation-Id")).toBe(mutation.id);
  }
  const unrelated = await db
    .insertInto("Folder")
    .values({ ownerUserId: id, parentId: root.id, name: "Quiet" })
    .returningAll()
    .executeTakeFirstOrThrow();
  expect(
    (
      await app.request(`/api/sync/snapshot?folderId=${unrelated.id}`, {
        headers,
      })
    ).status,
  ).toBe(200);
  const other = await createOwner();
  const otherSession = await authService.createSession(other.id, {});
  expect(
    (
      await app.request(`/api/sync/snapshot?folderId=${other.root.id}`, {
        headers: {
          cookie: `${SESSION_COOKIE_NAME}=${otherSession.sessionToken}`,
        },
      })
    ).status,
  ).toBe(200);

  // Out of attempts, a failed attempt would normally roll back and abort.
  // Here the bytes must stay where the committed rows point.
  await db
    .updateTable("StorageMutation")
    .set({ leaseExpiresAt: new Date(0), attemptCount: 20 })
    .where("id", "=", mutation.id)
    .returning("id")
    .executeTakeFirstOrThrow();
  const claimed = await claimStorageMutation({
    id: mutation.id,
    leaseOwner: "out-of-attempts",
  });
  await expect(
    executeClaimedStorageMutation({
      mutation: claimed!,
      filesRoot: getStorageRoot(),
      leaseOwner: "out-of-attempts",
      leaseToken: claimed!.leaseToken,
      commitMetadata: (tx) =>
        applyStorageMutationIntentMetadata(tx, mutation.intentJson),
      executionHook: async (boundary) => {
        if (boundary === "forward_steps_applied")
          throw new Error("disk hiccup");
      },
    }),
  ).rejects.toThrow("disk hiccup");
  expect(
    await db
      .selectFrom("StorageMutation")
      .selectAll()
      .where("id", "=", mutation.id)
      .executeTakeFirstOrThrow(),
  ).toMatchObject({ status: "retrying" });
  expect(await readFile(getStoragePath(movedKey))).toEqual(bytes);

  await db
    .updateTable("StorageMutation")
    .set({ nextAttemptAt: new Date(0) })
    .where("id", "=", mutation.id)
    .returning("id")
    .executeTakeFirstOrThrow();
  await recoverStorageMutations({ storagePaths: storagePaths() });
  expect(
    await db
      .selectFrom("StorageMutation")
      .selectAll()
      .where("id", "=", mutation.id)
      .executeTakeFirstOrThrow(),
  ).toMatchObject({ status: "succeeded", metadataOperationsApplied: 1530 });
  expect(
    await countRows(
      db
        .selectFrom("StorageMutationOperation")
        .where("mutationId", "=", mutation.id),
    ),
  ).toBe(0);
  expect(
    await countRows(
      db
        .selectFrom("File")
        .where("ownerUserId", "=", id)
        .where("storageKey", "like", `${targetKey}/%`),
    ),
  ).toBe(files.length);
  expect(
    (
      await db
        .selectFrom("Folder")
        .selectAll()
        .where("id", "=", folder.id)
        .executeTakeFirstOrThrow()
    ).name,
  ).toBe("Renamed");
  expect(
    (await app.request(`/api/sync/snapshot?folderId=${folder.id}`, { headers }))
      .status,
  ).toBe(200);
  await expect(assertStorageEntityReadable("file", sample.id)).resolves.toBe(
    undefined,
  );
}, 120_000);

it("leaves nothing behind when a chunked preparation is refused", async () => {
  const { id, root } = await createOwner();
  const { folder, files } = await seedLargeFolder(id, root.id);
  const mutationId = randomUUID();
  const entities = files.map((file, index) => ({
    entityType: "file" as const,
    entityId: file.id,
    // The last chunk names a revision the file no longer has.
    preRevision: index === files.length - 1 ? 7 : 0,
    postRevision: 1,
  }));
  await expect(
    prepareStorageMutation({
      id: mutationId,
      kind: "folder_trash",
      ownerUserId: id,
      intentJson: { version: 1, metadataOperations: [] },
      steps: [],
      resourceKeys: [`owner:${id}/files/${id}/Big`],
      entities,
    }),
  ).rejects.toBeInstanceOf(StorageMutationConflictError);
  expect(
    await countRows(
      db.selectFrom("StorageMutation").where("id", "=", mutationId),
    ),
  ).toBe(0);
  expect(
    await countRows(
      db
        .selectFrom("StorageMutationResource")
        .where("mutationId", "=", mutationId),
    ),
  ).toBe(0);
  // The folder is free for the next change.
  await service.renameFolder({
    actorUserId: id,
    actorRole: "member",
    folderId: folder.id,
    name: "Free",
  });
}, 120_000);

it("discards a preparation whose request stopped, and frees its locks", async () => {
  const { id } = await createOwner();
  const prepare = async (
    mutationId: string,
    idempotencyKey: string,
    name = "Big",
  ) => {
    await db
      .insertInto("StorageMutation")
      .values({
        id: mutationId,
        kind: "folder_trash",
        status: "preparing",
        ownerUserId: id,
        idempotencyKey,
        requestHash: "hash",
        intentJson: toJson({ version: 1, metadataOperations: [] }),
      })
      .execute();
    await db
      .insertInto("StorageMutationResource")
      .values({
        mutationId,
        resourceKey: `owner:${id}/files/${id}/${name}`,
        fenceToken: 0n,
      })
      .execute();
    return { id: mutationId, idempotencyKey };
  };
  const stale = await prepare(randomUUID(), randomUUID());
  await sql`
    UPDATE "StorageMutation" SET "updatedAt" = now() - interval '2 minutes'
    WHERE id = ${stale.id}`.execute(db);

  // A retry of the same request starts over instead of waiting on it.
  const { mutation, replayed } = await prepareStorageMutation({
    kind: "folder_trash",
    ownerUserId: id,
    idempotencyKey: stale.idempotencyKey,
    requestHash: "hash",
    intentJson: { version: 1, metadataOperations: [] },
    steps: [],
    resourceKeys: [`owner:${id}/files/${id}/Big`],
  });
  expect(replayed).toBe(false);
  expect(mutation.id).not.toBe(stale.id);
  expect(mutation.status).toBe("prepared");

  const other = await prepare(randomUUID(), randomUUID(), "Other");
  const fresh = await prepare(randomUUID(), randomUUID(), "Fresh");
  await sql`
    UPDATE "StorageMutation" SET "updatedAt" = now() - interval '2 minutes'
    WHERE id = ${other.id}`.execute(db);
  expect(await discardStalePreparingStorageMutations()).toBeGreaterThanOrEqual(
    1,
  );
  expect(
    await countRows(
      db.selectFrom("StorageMutation").where("id", "=", other.id),
    ),
  ).toBe(0);
  expect(
    await countRows(
      db
        .selectFrom("StorageMutationResource")
        .where("mutationId", "=", other.id),
    ),
  ).toBe(0);
  expect(
    await countRows(
      db.selectFrom("StorageMutation").where("id", "=", fresh.id),
    ),
  ).toBe(1);
});

const settled = async (operationId: string, actorUserId: string) => {
  for (let attempt = 0; attempt < 600; attempt += 1) {
    const operation = await readFolderOperation(operationId, {
      actorUserId,
      actorRole: "member",
    });
    if (operation && !["queued", "running"].includes(operation.status)) {
      return operation;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error("The background change did not settle.");
};

it("runs a large folder change in the background and reports how far it got", async () => {
  const { id, root, actor } = await createOwner();
  const { folder } = await seedLargeFolder(id, root.id);
  const totalCount = await countFolderTreeItems(id, folder.id);
  expect(totalCount).toBe(1 + SUBFOLDERS + SUBFOLDERS * FILES_PER_SUBFOLDER);
  const idempotencyKey = randomUUID();
  const started = await startFolderOperation({
    actor,
    run: (onStorageMutationPrepared) =>
      service.trashFolder({
        ...actor,
        folderId: folder.id,
        idempotencyKey,
        onStorageMutationPrepared,
      }),
  });
  const { operationId } = started;
  expect(started.totalCount).toBe(totalCount);
  expect(["queued", "running", "succeeded"]).toContain(started.status);
  expect(
    await db
      .selectFrom("StorageMutation")
      .selectAll()
      .where("id", "=", operationId)
      .executeTakeFirstOrThrow(),
  ).not.toMatchObject({ status: "preparing" });
  // A retry of the request follows the change already under way.
  const retried = await startFolderOperation({
    actor,
    run: (onStorageMutationPrepared) =>
      service.trashFolder({
        ...actor,
        folderId: folder.id,
        idempotencyKey,
        onStorageMutationPrepared,
      }),
  });
  expect(retried.operationId).toBe(operationId);

  const done = await settled(operationId, id);
  expect(done).toMatchObject({
    status: "succeeded",
    doneCount: totalCount,
    response: { folder: { id: folder.id } },
  });
  expect(
    await db
      .selectFrom("StorageMutation")
      .selectAll()
      .where("id", "=", operationId)
      .executeTakeFirstOrThrow(),
  ).toMatchObject({ kind: "folder_trash", status: "succeeded" });
  expect(
    (
      await db
        .selectFrom("Folder")
        .selectAll()
        .where("id", "=", folder.id)
        .executeTakeFirstOrThrow()
    ).deletedAt,
  ).not.toBeNull();
  // Another account cannot see it.
  expect(
    await readFolderOperation(operationId, {
      ...actor,
      actorUserId: randomUUID(),
    }),
  ).toBeNull();
}, 120_000);

it("refuses an invalid change before accepting it in the background", async () => {
  const { id, root, actor } = await createOwner();
  const { folder } = await seedLargeFolder(id, root.id);
  await db
    .insertInto("Folder")
    .values({ ownerUserId: id, name: "Taken", parentId: root.id })
    .execute();
  await expect(
    startFolderOperation({
      actor,
      run: (onStorageMutationPrepared) =>
        service.renameFolder({
          ...actor,
          folderId: folder.id,
          name: "Taken",
          onStorageMutationPrepared,
        }),
    }),
  ).rejects.toMatchObject({ status: 409 });
  expect(
    await countRows(
      db.selectFrom("StorageMutation").where("ownerUserId", "=", id),
    ),
  ).toBe(0);
  expect(
    (
      await db
        .selectFrom("Folder")
        .selectAll()
        .where("id", "=", folder.id)
        .executeTakeFirstOrThrow()
    ).name,
  ).toBe("Big");
}, 120_000);

it("keeps an accepted operation after the web request stops before execution", async () => {
  const { id, root, actor } = await createOwner();
  let finishPlanning!: () => void;
  const planning = new Promise<void>((resolve) => {
    finishPlanning = resolve;
  });
  let accepted = false;
  const started = startFolderOperation({
    actor,
    run: async (onPrepared) => {
      await planning;
      const { mutation } = await prepareLargeRename(id, root.id);
      onPrepared(mutation.id);
      throw new StorageMutationAbruptInterruptionError("forward_steps_applied");
    },
  });
  void started.then(() => {
    accepted = true;
  });
  await countRows(
    db.selectFrom("StorageMutation").where("ownerUserId", "=", id),
  );
  expect(accepted).toBe(false);
  finishPlanning();
  const operation = await started;
  expect(operation.status).toBe("queued");
  expect(
    await db
      .selectFrom("StorageMutation")
      .selectAll()
      .where("id", "=", operation.operationId)
      .executeTakeFirstOrThrow(),
  ).toMatchObject({ status: "prepared" });
  vi.resetModules();
  const fresh = await import("./folder-operation");
  expect(
    await fresh.readFolderOperation(operation.operationId, actor),
  ).toMatchObject({ status: "queued" });
  // The worker takes over once the request had its time to run the change.
  await db
    .updateTable("StorageMutation")
    .set({ updatedAt: new Date(Date.now() - 60_000) })
    .where("id", "=", operation.operationId)
    .returning("id")
    .executeTakeFirstOrThrow();
  await recoverStorageMutations({ storagePaths: storagePaths() });
  expect(
    await fresh.readFolderOperation(operation.operationId, actor),
  ).toMatchObject({ status: "succeeded" });
  const file = await db
    .selectFrom("File")
    .selectAll()
    .where("ownerUserId", "=", id)
    .executeTakeFirstOrThrow();
  expect(await readFile(getStoragePath(file.storageKey))).toEqual(bytes);
}, 120_000);

it("checks the full request when a background rename or move is retried", async () => {
  const { id, root, actor } = await createOwner();
  const { folder, files } = await seedLargeFolder(id, root.id, 70);
  const { sessionToken } = await authService.createSession(id, {});
  const request = (action: string, key: string, body: object) =>
    app.request(`/api/files/folders/${folder.id}/${action}`, {
      method: "POST",
      headers: {
        cookie: `${SESSION_COOKIE_NAME}=${sessionToken}`,
        "Content-Type": "application/json",
        Prefer: "respond-async",
        "Idempotency-Key": key,
      },
      body: JSON.stringify(body),
    });
  const renameKey = randomUUID();
  const first = await request("rename", renameKey, { name: "First" });
  expect(first.status).toBe(202);
  const rename = await first.json();
  const changedName = await request("rename", renameKey, { name: "Second" });
  expect(changedName.status).toBe(409);
  expect(await changedName.json()).toMatchObject({
    code: "STORAGE_IDEMPOTENCY_KEY_REUSED",
  });
  const retry = await request("rename", renameKey, { name: "First" });
  expect(retry.status).toBe(202);
  expect(await retry.json()).toMatchObject({ operationId: rename.operationId });
  await settled(rename.operationId, id);
  const completedRetry = await request("rename", renameKey, { name: "First" });
  expect(await completedRetry.json()).toMatchObject({
    operationId: rename.operationId,
    status: "succeeded",
  });
  const destinations = await Promise.all(
    ["Left", "Right"].map(
      async (name) =>
        (await service.createFolder({ ...actor, parentId: root.id, name }))
          .folder,
    ),
  );
  const moveKey = randomUUID();
  const moved = await request("move", moveKey, {
    destinationFolderId: destinations[0]!.id,
  });
  expect(moved.status).toBe(202);
  const move = await moved.json();
  const changedTarget = await request("move", moveKey, {
    destinationFolderId: destinations[1]!.id,
  });
  expect(changedTarget.status).toBe(409);
  expect(await changedTarget.json()).toMatchObject({
    code: "STORAGE_IDEMPOTENCY_KEY_REUSED",
  });
  await settled(move.operationId, id);
  expect(
    await db
      .selectFrom("Folder")
      .selectAll()
      .where("id", "=", folder.id)
      .executeTakeFirstOrThrow(),
  ).toMatchObject({ name: "First", parentId: destinations[0]!.id });
  const saved = await db
    .selectFrom("File")
    .selectAll()
    .where("id", "=", files[0]!.id)
    .executeTakeFirstOrThrow();
  expect(await readFile(getStoragePath(saved.storageKey))).toEqual(bytes);
}, 120_000);

it("refuses sync snapshots of subfolders already deleted by a commit chunk", async () => {
  const { id, root, actor } = await createOwner();
  const { folder, subfolders } = await seedLargeFolder(id, root.id);
  const { sessionToken } = await authService.createSession(id, {});
  const headers = { cookie: `${SESSION_COOKIE_NAME}=${sessionToken}` };
  let checked = false;
  faults.boundary = async (boundary) => {
    if (boundary !== "metadata_chunk_applied") return;
    checked = true;
    const child = await db
      .selectFrom("Folder")
      .selectAll()
      .where("id", "=", subfolders[0]!.id)
      .executeTakeFirstOrThrow();
    expect(child.deletedAt).not.toBeNull();
    expect(
      (
        await db
          .selectFrom("Folder")
          .selectAll()
          .where("id", "=", folder.id)
          .executeTakeFirstOrThrow()
      ).deletedAt,
    ).toBeNull();
    for (const folderId of [root.id, folder.id, child.id]) {
      const response = await app.request(
        `/api/sync/snapshot?folderId=${folderId}`,
        { headers },
      );
      expect(response.status).toBe(503);
      expect(await response.json()).toMatchObject({
        code: "STORAGE_MUTATION_RECOVERING",
      });
    }
    throw new StorageMutationAbruptInterruptionError("metadata_chunk_applied");
  };
  try {
    await expect(
      service.trashFolder({ ...actor, folderId: folder.id }),
    ).rejects.toMatchObject({ code: "STORAGE_MUTATION_RECOVERING" });
    expect(checked).toBe(true);
  } finally {
    faults.boundary = undefined;
  }
  const mutation = await latestMutation(id, "folder_trash");
  await db
    .updateTable("StorageMutation")
    .set({ leaseExpiresAt: new Date(0) })
    .where("id", "=", mutation.id)
    .returning("id")
    .executeTakeFirstOrThrow();
  await recoverStorageMutations({ storagePaths: storagePaths() });
  expect((await latestMutation(id, "folder_trash")).status).toBe("succeeded");
  expect(
    (
      await app.request(`/api/sync/snapshot?folderId=${subfolders[0]!.id}`, {
        headers,
      })
    ).status,
  ).toBe(404);
}, 120_000);

it("counts active members and restore membership without separate trash entries", async () => {
  const { id, root, actor } = await createOwner();
  const { folder } = await seedLargeFolder(id, root.id, 70);
  const parent = (
    await service.createFolder({ ...actor, parentId: root.id, name: "Parent" })
  ).folder;
  await service.moveFolder({
    ...actor,
    folderId: folder.id,
    destinationFolderId: parent.id,
  });
  const active = (
    await service.createFolder({
      ...actor,
      parentId: parent.id,
      name: "Active",
    })
  ).folder;
  const upload = await service.uploadFiles({
    ...actor,
    folderId: active.id,
    items: [
      {
        clientKey: "separate",
        originalName: "Separate.txt",
        conflictStrategy: "fail",
        file: new File([bytes], "Separate.txt"),
      },
    ],
  });
  const separateId = upload.uploadedFiles[0]!.id;
  await service.trashFile({ ...actor, fileId: separateId });
  await service.trashFolder({ ...actor, folderId: folder.id });
  expect(await countFolderTreeItems(id, parent.id)).toBe(2);
  const { sessionToken } = await authService.createSession(id, {});
  const request = (action: string, body = {}) =>
    app.request(`/api/files/folders/${parent.id}/${action}`, {
      method: "POST",
      headers: {
        cookie: `${SESSION_COOKIE_NAME}=${sessionToken}`,
        "Content-Type": "application/json",
        Prefer: "respond-async",
      },
      body: JSON.stringify(body),
    });
  expect((await request("rename", { name: "Small" })).status).toBe(200);
  const target = (
    await service.createFolder({
      ...actor,
      parentId: root.id,
      name: "Destination",
    })
  ).folder;
  expect(
    (await request("move", { destinationFolderId: target.id })).status,
  ).toBe(200);
  expect((await request("trash")).status).toBe(200);
  expect(await countFolderTreeItems(id, parent.id)).toBe(2);
  expect((await request("restore")).status).toBe(200);
  expect(
    (
      await db
        .selectFrom("Folder")
        .selectAll()
        .where("id", "=", folder.id)
        .executeTakeFirstOrThrow()
    ).deletedAt,
  ).not.toBeNull();
  expect(
    (
      await db
        .selectFrom("File")
        .selectAll()
        .where("id", "=", separateId)
        .executeTakeFirstOrThrow()
    ).deletedAt,
  ).not.toBeNull();
}, 120_000);

it("keeps a partial restore asynchronous when the accepted request is retried", async () => {
  const { id, root, actor } = await createOwner();
  const { folder } = await seedLargeFolder(id, root.id, 70);
  await service.trashFolder({ ...actor, folderId: folder.id });
  const { sessionToken } = await authService.createSession(id, {});
  const key = randomUUID();
  const restore = () =>
    app.request(`/api/files/folders/${folder.id}/restore`, {
      method: "POST",
      headers: {
        cookie: `${SESSION_COOKIE_NAME}=${sessionToken}`,
        Prefer: "respond-async",
        "Idempotency-Key": key,
      },
    });
  let interrupted!: () => void;
  const stopped = new Promise<void>((resolve) => {
    interrupted = resolve;
  });
  faults.boundary = async (boundary) => {
    if (boundary !== "metadata_chunk_applied") return;
    interrupted();
    throw new StorageMutationAbruptInterruptionError("metadata_chunk_applied");
  };
  let operationId: string;
  try {
    const first = await restore();
    expect(first.status).toBe(202);
    operationId = (await first.json()).operationId;
    await stopped;
    expect(await countFolderTreeItems(id, folder.id)).toBeLessThan(2000);
    expect(await countFolderTreeItems(id, folder.id, key)).toBe(2131);
    const retry = await restore();
    expect(retry.status).toBe(202);
    expect(await retry.json()).toMatchObject({ operationId });
  } finally {
    faults.boundary = undefined;
  }
  await db
    .updateTable("StorageMutation")
    .set({ leaseExpiresAt: new Date(0) })
    .where("id", "=", operationId!)
    .returning("id")
    .executeTakeFirstOrThrow();
  await recoverStorageMutations({ storagePaths: storagePaths() });
  expect(await readFolderOperation(operationId!, actor)).toMatchObject({
    status: "succeeded",
    totalCount: 2131,
  });
}, 120_000);

const runSql = async (sql: string) => {
  const client = new Client({
    connectionString: inject("postgresDatabaseUrl"),
  });
  await client.connect();
  try {
    return await client.query(sql);
  } finally {
    await client.end();
  }
};

it("finishes a large change while another connection holds its row for a moment", async () => {
  const { id, root } = await createOwner();
  const { mutation, files, targetKey } = await prepareLargeRename(id, root.id);
  // A commit on a slow disk keeps the change's row locked for seconds.
  const holder = new Client({
    connectionString: inject("postgresDatabaseUrl"),
  });
  await holder.connect();
  let released: Promise<unknown> | undefined;
  try {
    const result = await claimAndExecuteStorageMutation({
      mutationId: mutation.id,
      filesRoot: getStorageRoot(),
      leaseOwner: "slow-disk",
      commitMetadata: (tx) =>
        applyStorageMutationIntentMetadata(tx, mutation.intentJson),
      executionHook: async (boundary) => {
        if (boundary !== "cleanup_steps_applied") return;
        await holder.query("BEGIN");
        await holder.query(
          `SELECT id FROM "StorageMutation" WHERE id = $1 FOR UPDATE`,
          [mutation.id],
        );
        released = new Promise((resolve) => setTimeout(resolve, 1_000)).then(
          () => holder.query("COMMIT"),
        );
      },
    });
    expect(result).not.toBeNull();
  } finally {
    await released;
    await holder.end();
  }
  expect(
    await db
      .selectFrom("StorageMutation")
      .selectAll()
      .where("id", "=", mutation.id)
      .executeTakeFirstOrThrow(),
  ).toMatchObject({ status: "succeeded" });
  expect(
    await countRows(
      db
        .selectFrom("File")
        .where("ownerUserId", "=", id)
        .where("storageKey", "like", `${targetKey}/%`),
    ),
  ).toBe(files.length);
}, 120_000);

const operationRowsMigration = new URL(
  "../../../../packages/db/prisma/migrations/20261126120000_storage_mutation_operations/migration.sql",
  import.meta.url,
);

it("moves a change stopped by v2.0.0 into operation rows, and it resumes at the next chunk", async () => {
  const { id, root } = await createOwner();
  const { mutation, files, targetKey } = await prepareLargeRename(
    id,
    root.id,
    70,
  );
  let chunks = 0;
  await expect(
    claimAndExecuteStorageMutation({
      mutationId: mutation.id,
      filesRoot: getStorageRoot(),
      leaseOwner: "crashed",
      commitMetadata: (tx) =>
        applyStorageMutationIntentMetadata(tx, mutation.intentJson),
      executionHook: async (boundary) => {
        if (boundary === "metadata_chunk_applied" && ++chunks === 2) {
          throw new StorageMutationAbruptInterruptionError(boundary);
        }
      },
    }),
  ).rejects.toBeInstanceOf(StorageMutationAbruptInterruptionError);

  // Put the change back the way v2.0.0 stored it: one list and its range.
  const stopped = await db
    .selectFrom("StorageMutation")
    .selectAll()
    .where("id", "=", mutation.id)
    .executeTakeFirstOrThrow();
  const stoppedOperations = await db
    .selectFrom("StorageMutationOperation")
    .selectAll()
    .where("mutationId", "=", mutation.id)
    .orderBy("ordinal")
    .execute();
  expect(stopped.metadataOperationsApplied).toBe(
    2 * STORAGE_MUTATION_CHUNK_SIZE,
  );
  const { bulkOperationCount, metadataOperations, ...intent } =
    stopped.intentJson as {
      bulkOperationCount: number;
      metadataOperations: JsonValue[];
    };
  await db
    .updateTable("StorageMutation")
    .set({
      intentJson: toJson({
        ...intent,
        metadataOperations: [
          ...stoppedOperations.map((row) => row.operation as JsonValue),
          ...metadataOperations,
        ],
        bulkOperationsEnd: bulkOperationCount,
      }),
    })
    .where("id", "=", mutation.id)
    .returning("id")
    .executeTakeFirstOrThrow();
  // A small plan never used its range, a broken one must stay broken, and a
  // finished one is never read again.
  const legacy = (intentJson: JsonValue, status = "recovery_required") =>
    db
      .insertInto("StorageMutation")
      .values({
        kind: "folder_rename",
        status,
        ownerUserId: id,
        intentJson: toJson(intentJson),
      })
      .returningAll()
      .executeTakeFirstOrThrow();
  const small = await legacy({
    version: 1,
    metadataOperations: [{ action: "delete_trash_entry", entityId: "a" }],
    bulkOperationsEnd: 1,
  });
  const broken = await legacy({
    version: 1,
    metadataOperations: [],
    bulkOperationsEnd: "later",
  });
  const notAList = await legacy({
    version: 1,
    metadataOperations: {},
    bulkOperationsEnd: 1,
  });
  const finishedIntent = {
    version: 1,
    metadataOperations: Array.from({ length: 1001 }, (_, index) => ({
      action: "delete_trash_entry",
      entityId: `t${index}`,
    })),
    bulkOperationsEnd: 1001,
  };
  const finished = await legacy(finishedIntent, "succeeded");

  // One query, so a failed migration rolls the drop back too.
  const migration = await readFile(operationRowsMigration, "utf8");
  await runSql(`DROP TABLE "StorageMutationOperation";\n${migration}`);

  const migrated = await db
    .selectFrom("StorageMutation")
    .selectAll()
    .where("id", "=", mutation.id)
    .executeTakeFirstOrThrow();
  expect(migrated.intentJson).toMatchObject({
    bulkOperationCount: 2130,
    metadataOperations: metadataOperations,
  });
  expect(migrated.intentJson).not.toHaveProperty("bulkOperationsEnd");
  expect(
    (
      await db
        .selectFrom("StorageMutationOperation")
        .selectAll()
        .where("mutationId", "=", mutation.id)
        .orderBy("ordinal")
        .execute()
    ).map((row) => row.operation),
  ).toEqual(stoppedOperations.map((row) => row.operation));
  expect(
    (
      await db
        .selectFrom("StorageMutation")
        .selectAll()
        .where("id", "=", small.id)
        .executeTakeFirstOrThrow()
    ).intentJson,
  ).toEqual({
    version: 1,
    metadataOperations: [{ action: "delete_trash_entry", entityId: "a" }],
  });
  expect(
    (
      await db
        .selectFrom("StorageMutation")
        .selectAll()
        .where("id", "=", broken.id)
        .executeTakeFirstOrThrow()
    ).intentJson,
  ).toMatchObject({ bulkOperationsEnd: "later" });
  expect(
    (
      await db
        .selectFrom("StorageMutation")
        .selectAll()
        .where("id", "=", notAList.id)
        .executeTakeFirstOrThrow()
    ).intentJson,
  ).toEqual({ version: 1, metadataOperations: {}, bulkOperationsEnd: 1 });
  expect(
    (
      await db
        .selectFrom("StorageMutation")
        .selectAll()
        .where("id", "=", finished.id)
        .executeTakeFirstOrThrow()
    ).intentJson,
  ).toEqual(finishedIntent);
  const others = [small.id, broken.id, notAList.id, finished.id];
  expect(
    await countRows(
      db
        .selectFrom("StorageMutationOperation")
        .where("mutationId", "in", others),
    ),
  ).toBe(0);
  await db.deleteFrom("StorageMutation").where("id", "in", others).execute();

  // A chunk applied twice would fail its revision check and stop for review.
  await db
    .updateTable("StorageMutation")
    .set({ leaseExpiresAt: new Date(0) })
    .where("id", "=", mutation.id)
    .returning("id")
    .executeTakeFirstOrThrow();
  await recoverStorageMutations({ storagePaths: storagePaths() });
  expect(
    await db
      .selectFrom("StorageMutation")
      .selectAll()
      .where("id", "=", mutation.id)
      .executeTakeFirstOrThrow(),
  ).toMatchObject({ status: "succeeded", metadataOperationsApplied: 2130 });
  expect(
    await countRows(
      db
        .selectFrom("File")
        .where("ownerUserId", "=", id)
        .where("storageKey", "like", `${targetKey}/%`),
    ),
  ).toBe(files.length);
  expect(
    await countRows(
      db
        .selectFrom("StorageMutationOperation")
        .where("mutationId", "=", mutation.id),
    ),
  ).toBe(0);
}, 120_000);

it("finds stored previews among more files than PostgreSQL takes as separate values", async () => {
  const { id, root } = await createOwner();
  const file = await db
    .insertInto("File")
    .values({
      ownerUserId: id,
      folderId: root.id,
      originalName: "photo.jpg",
      storageKey: `files/${id}/photo.jpg`,
      mimeType: "image/jpeg",
      sizeBytes: 3,
    })
    .returningAll()
    .executeTakeFirstOrThrow();
  const derivative = await db
    .insertInto("MediaDerivative")
    .values({
      fileId: file.id,
      kind: "thumbnail",
      profile: "thumb-480",
      status: "ready",
      storageKey: `derivatives/${file.id}.webp`,
      sizeBytes: 2,
    })
    .returningAll()
    .executeTakeFirstOrThrow();
  const ids = Array.from({ length: 40_000 }, () => randomUUID());
  expect(await findStoredMediaDerivatives([...ids, file.id])).toEqual([
    {
      id: derivative.id,
      storageKey: derivative.storageKey,
      sizeBytes: 2n,
      storageRevision: 0,
    },
  ]);
});
