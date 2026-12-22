import { createHash, randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import {
  access,
  chmod,
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  utimes,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { once } from "node:events";

import {
  type Db,
  getDb,
  type JsonValue,
  sql,
  toJson,
} from "@staaash/db/client";
import {
  applyStorageMutationIntentMetadata,
  buildStorageMutationChildRequestHashPayload,
  claimStorageMutation,
  markStorageMutationStepsApplied,
  nextStorageMutationDueAt,
  prepareStorageMutation,
  prepareStorageMutationParent,
  recordStorageMutationParentChild,
  renewStorageMutationLease,
  retryStorageMutation,
  STORAGE_MUTATION_READY_CHANNEL,
  StorageMutationConflictError,
  StorageMutationFenceError,
  StorageMutationRejectedError,
  storagePathResourceKey,
  type RecoverableStorageMutationIntent,
  type StorageMetadataOperation,
} from "@staaash/db/storage-mutations";
import {
  applyStorageMutationSteps,
  calculateCapturedTreeManifestDigest,
  captureTreeManifest,
  claimAndExecuteStorageMutation,
  EMPTY_TREE_MANIFEST_DIGEST,
  hashFileWithStat,
  StorageMutationAbruptInterruptionError,
  StorageMutationAmbiguityError,
  STORAGE_MUTATION_MAX_PRECOMMIT_ATTEMPTS,
  type StorageMutationExecutionBoundary,
} from "@staaash/db/storage-mutation-executor";
import { Client } from "pg";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  inject,
  it,
} from "vite-plus/test";

import { recoverStorageMutations } from "../../worker/src/handlers/storage-mutation-recovery.js";
import { hashWorkerStorageRequest } from "../../worker/src/durable-storage-mutation.js";
import { assertIsolatedPostgresTestTarget } from "../vitest.postgres.global";
import { countRows } from "./count-rows.test-helper";

const db = getDb();
const storageRoot = () => inject("postgresStorageRoot");
const storagePaths = () => ({
  filesRoot: storageRoot(),
  tmpRoot: path.join(storageRoot(), "tmp"),
  heartbeatPath: path.join(storageRoot(), "tmp", "worker-heartbeat.json"),
  pendingDeleteRoot: path.join(storageRoot(), "tmp", "pending-delete"),
  uploadStagingTtlMs: 1,
});

const assertTestIsolation = () =>
  assertIsolatedPostgresTestTarget({
    databaseUrl: inject("postgresDatabaseUrl"),
    databaseName: inject("postgresDatabaseName"),
  });

const createUser = async () => {
  const id = randomUUID();
  return db
    .insertInto("User")
    .values({
      id,
      email: `${id}@sto-02.test`,
      storageId: `storage-${id}`,
      passwordHash: "test-only",
    })
    .returningAll()
    .executeTakeFirstOrThrow();
};

const intent = (
  metadataOperations: StorageMetadataOperation[],
): RecoverableStorageMutationIntent => ({
  version: 1,
  metadataOperations,
});

const execute = async (
  mutation: Awaited<ReturnType<typeof prepareStorageMutation>>["mutation"],
  options: {
    leaseOwner?: string;
    beforeMetadata?: (tx: Db) => Promise<unknown>;
  } = {},
) =>
  claimAndExecuteStorageMutation({
    mutationId: mutation.id,
    filesRoot: storageRoot(),
    leaseOwner: options.leaseOwner ?? `test:${randomUUID()}`,
    commitMetadata: async (tx) => {
      await options.beforeMetadata?.(tx);
      return applyStorageMutationIntentMetadata(tx, mutation.intentJson);
    },
  });

const forceMutationRecoveryNow = (mutationId: string) =>
  db
    .updateTable("StorageMutation")
    .set({ leaseExpiresAt: new Date(0), nextAttemptAt: new Date(0) })
    .where("id", "=", mutationId)
    .returningAll()
    .executeTakeFirstOrThrow();

/** As if the request stopped a minute ago, before it ran the change. */
const passPreparedGrace = (mutationId: string) =>
  db
    .updateTable("StorageMutation")
    .set({ updatedAt: new Date(Date.now() - 60_000) })
    .where("id", "=", mutationId)
    .returningAll()
    .executeTakeFirstOrThrow();

type ExecutorFamily =
  | "ordinary upload create"
  | "resumable upload replace"
  | "file move"
  | "folder tree move"
  | "file purge"
  | "derivative replacement"
  | "archive replacement";

const executorBoundaryCases: Array<{
  family: ExecutorFamily;
  boundary: StorageMutationExecutionBoundary;
  phase: "forward" | "cleanup" | null;
}> = [
  {
    family: "ordinary upload create",
    boundary: "filesystem_step_applied",
    phase: "forward",
  },
  {
    family: "resumable upload replace",
    boundary: "forward_steps_applied",
    phase: null,
  },
  {
    family: "file move",
    boundary: "metadata_committed",
    phase: null,
  },
  {
    family: "folder tree move",
    boundary: "finalization_started",
    phase: null,
  },
  {
    family: "file purge",
    boundary: "filesystem_step_applied",
    phase: "cleanup",
  },
  {
    family: "derivative replacement",
    boundary: "cleanup_steps_applied",
    phase: null,
  },
  {
    family: "archive replacement",
    boundary: "completed",
    phase: null,
  },
];

type BoundaryFixture = {
  mutation: Awaited<ReturnType<typeof prepareStorageMutation>>["mutation"];
  assertInterrupted(): Promise<void>;
  assertRecovered(): Promise<void>;
};

const storagePath = (key: string) =>
  path.join(storageRoot(), ...key.split("/"));

const checksumOf = (bytes: Buffer) =>
  createHash("sha256").update(bytes).digest("hex");

const expectStorageMissing = async (key: string) => {
  await expect(access(storagePath(key))).rejects.toMatchObject({
    code: "ENOENT",
  });
};

const expectStorageBytes = async (key: string, bytes: Buffer) => {
  await expect(readFile(storagePath(key))).resolves.toEqual(bytes);
};

const prepareOrdinaryUploadCreateFixture =
  async (): Promise<BoundaryFixture> => {
    const user = await createUser();
    const folder = await db
      .insertInto("Folder")
      .values({ ownerUserId: user.id, name: "Files", isFilesRoot: true })
      .returningAll()
      .executeTakeFirstOrThrow();
    const fileId = randomUUID();
    const bytes = Buffer.from(`ordinary-upload-${fileId}`);
    const checksum = checksumOf(bytes);
    const sourceKey = `tmp/uploads/${fileId}.part`;
    const targetKey = `files/${user.storageId}/ordinary-${fileId}.bin`;
    await mkdir(path.dirname(storagePath(sourceKey)), { recursive: true });
    await writeFile(storagePath(sourceKey), bytes);
    const prepared = await prepareStorageMutation({
      kind: "upload_create",
      ownerUserId: user.id,
      initialResultJson: { file: { id: fileId } },
      idempotencyKey: randomUUID(),
      requestHash: randomUUID(),
      intentJson: intent([
        {
          action: "assert_owner_quota",
          ownerUserId: user.id,
          additionalBytes: String(bytes.length),
        },
        {
          action: "create_file",
          data: {
            id: fileId,
            ownerUserId: user.id,
            folderId: folder.id,
            originalName: "ordinary.bin",
            storageKey: targetKey,
            mimeType: "application/octet-stream",
            sizeBytes: String(bytes.length),
            contentChecksum: checksum,
          },
        },
      ]) as unknown as JsonValue,
      steps: [
        {
          action: "rename",
          sourceKey,
          targetKey,
          expectedNodeType: "file",
          expectedSizeBytes: BigInt(bytes.length),
          expectedChecksum: checksum,
        },
      ],
      entities: [
        {
          entityType: "file",
          entityId: fileId,
          preRevision: -1,
          postRevision: 0,
          beforeJson: null,
          afterJson: { storageKey: targetKey, contentChecksum: checksum },
        },
      ],
    });
    return {
      mutation: prepared.mutation,
      assertInterrupted: async () => {
        await expect(
          db
            .selectFrom("File")
            .selectAll()
            .where("id", "=", fileId)
            .executeTakeFirst(),
        ).resolves.toBeUndefined();
        await expectStorageMissing(sourceKey);
        await expectStorageBytes(targetKey, bytes);
        await expect(
          db
            .selectFrom("StorageMutationStep")
            .select("status")
            .where("id", "=", prepared.mutation.steps[0]!.id)
            .executeTakeFirstOrThrow(),
        ).resolves.toEqual({ status: "pending" });
      },
      assertRecovered: async () => {
        await expect(
          db
            .selectFrom("File")
            .selectAll()
            .where("id", "=", fileId)
            .executeTakeFirstOrThrow(),
        ).resolves.toMatchObject({
          storageKey: targetKey,
          contentChecksum: checksum,
          storageRevision: 0,
        });
        await expectStorageBytes(targetKey, bytes);
        const completed = await db
          .selectFrom("StorageMutation")
          .select("status")
          .where("id", "=", prepared.mutation.id)
          .executeTakeFirstOrThrow();
        const recordsIn = (
          table: "StorageMutationStep" | "StorageMutationEntity",
        ) =>
          db
            .selectFrom(table)
            .selectAll()
            .where("mutationId", "=", prepared.mutation.id)
            .execute();
        expect(completed.status).toBe("succeeded");
        for (const step of await recordsIn("StorageMutationStep")) {
          expect(step).toMatchObject({
            sourceKey: null,
            targetKey: null,
            expectedChecksum: null,
            expectedSizeBytes: null,
            treeManifestDigest: null,
          });
        }
        for (const entity of await recordsIn("StorageMutationEntity")) {
          expect(entity).toMatchObject({ beforeJson: null, afterJson: null });
        }
        expect(
          await db
            .selectFrom("StorageMutationResource")
            .select("id")
            .where("mutationId", "=", prepared.mutation.id)
            .where("releasedAt", "is", null)
            .execute(),
        ).toEqual([]);
      },
    };
  };

const prepareResumableUploadReplaceFixture =
  async (): Promise<BoundaryFixture> => {
    const user = await createUser();
    const folder = await db
      .insertInto("Folder")
      .values({ ownerUserId: user.id, name: "Files", isFilesRoot: true })
      .returningAll()
      .executeTakeFirstOrThrow();
    const fileId = randomUUID();
    const sessionId = randomUUID();
    const mutationId = randomUUID();
    const oldBytes = Buffer.from(`old-upload-${fileId}`);
    const newBytes = Buffer.from(`new-upload-${fileId}`);
    const oldChecksum = checksumOf(oldBytes);
    const newChecksum = checksumOf(newBytes);
    const targetKey = `files/${user.storageId}/replace-${fileId}.bin`;
    const sourceKey = `tmp/upload-sessions/${sessionId}.part`;
    const incomingKey = `tmp/incoming/${mutationId}/replace.bin`;
    const backupKey = `tmp/backup/${mutationId}/replace.bin`;
    await mkdir(path.dirname(storagePath(sourceKey)), { recursive: true });
    await mkdir(path.dirname(storagePath(targetKey)), { recursive: true });
    await writeFile(storagePath(sourceKey), newBytes);
    await writeFile(storagePath(targetKey), oldBytes);
    await db
      .insertInto("File")
      .values({
        id: fileId,
        ownerUserId: user.id,
        folderId: folder.id,
        originalName: "replace.bin",
        storageKey: targetKey,
        mimeType: "application/octet-stream",
        sizeBytes: BigInt(oldBytes.length),
        contentChecksum: oldChecksum,
      })
      .execute();
    await db
      .insertInto("UploadSession")
      .values({
        id: sessionId,
        ownerUserId: user.id,
        folderId: folder.id,
        originalName: "replace.bin",
        mimeType: "application/octet-stream",
        totalSizeBytes: BigInt(newBytes.length),
        receivedBytes: BigInt(newBytes.length),
        expectedChecksum: newChecksum,
        tmpPath: sourceKey,
        conflictStrategy: "replace",
        status: "committing",
        expiresAt: new Date("2030-08-01T00:00:00.000Z"),
      })
      .execute();
    const completedAt = new Date("2030-07-28T12:00:00.000Z");
    const prepared = await prepareStorageMutation({
      id: mutationId,
      kind: "upload_replace",
      ownerUserId: user.id,
      idempotencyKey: `resumable:${sessionId}:complete`,
      requestHash: randomUUID(),
      uploadSessionId: sessionId,
      intentJson: intent([
        {
          action: "update",
          entityType: "file",
          entityId: fileId,
          preRevision: 0,
          data: {
            mimeType: "application/octet-stream",
            sizeBytes: String(newBytes.length),
            contentChecksum: newChecksum,
            folderId: folder.id,
          },
        },
        {
          action: "complete_upload_session",
          entityId: sessionId,
          ownerUserId: user.id,
          committedFileId: fileId,
          completedAt: completedAt.toISOString(),
          storageMutationId: mutationId,
        },
      ]) as unknown as JsonValue,
      steps: [
        {
          action: "rename",
          sourceKey,
          targetKey: incomingKey,
          expectedNodeType: "file",
          expectedSizeBytes: BigInt(newBytes.length),
          expectedChecksum: newChecksum,
        },
        {
          action: "rename",
          sourceKey: targetKey,
          targetKey: backupKey,
          expectedNodeType: "file",
          expectedSizeBytes: BigInt(oldBytes.length),
          expectedChecksum: oldChecksum,
        },
        {
          action: "rename",
          sourceKey: incomingKey,
          targetKey,
          expectedNodeType: "file",
          expectedSizeBytes: BigInt(newBytes.length),
          expectedChecksum: newChecksum,
        },
        {
          action: "delete_file",
          targetKey: backupKey,
          expectedNodeType: "file",
          expectedSizeBytes: BigInt(oldBytes.length),
          expectedChecksum: oldChecksum,
        },
      ],
      entities: [
        {
          entityType: "file",
          entityId: fileId,
          preRevision: 0,
          postRevision: 1,
          beforeJson: { contentChecksum: oldChecksum },
          afterJson: { contentChecksum: newChecksum },
        },
        {
          entityType: "upload_session",
          entityId: sessionId,
          preRevision: 0,
          postRevision: 0,
          beforeJson: { status: "committing" },
          afterJson: { status: "completed", committedFileId: fileId },
        },
      ],
    });
    return {
      mutation: prepared.mutation,
      assertInterrupted: async () => {
        await expect(
          db
            .selectFrom("File")
            .selectAll()
            .where("id", "=", fileId)
            .executeTakeFirstOrThrow(),
        ).resolves.toMatchObject({
          contentChecksum: oldChecksum,
          storageRevision: 0,
        });
        await expect(
          db
            .selectFrom("UploadSession")
            .selectAll()
            .where("id", "=", sessionId)
            .executeTakeFirstOrThrow(),
        ).resolves.toMatchObject({
          status: "committing",
          committedFileId: null,
          storageMutationId: mutationId,
        });
        await expectStorageBytes(targetKey, newBytes);
        await expectStorageBytes(backupKey, oldBytes);
        await expectStorageMissing(sourceKey);
        await expectStorageMissing(incomingKey);
      },
      assertRecovered: async () => {
        await expect(
          db
            .selectFrom("File")
            .selectAll()
            .where("id", "=", fileId)
            .executeTakeFirstOrThrow(),
        ).resolves.toMatchObject({
          sizeBytes: BigInt(newBytes.length),
          contentChecksum: newChecksum,
          storageRevision: 1,
        });
        await expect(
          db
            .selectFrom("UploadSession")
            .selectAll()
            .where("id", "=", sessionId)
            .executeTakeFirstOrThrow(),
        ).resolves.toMatchObject({
          status: "completed",
          terminalAt: completedAt,
          stagingReleasedAt: completedAt,
          committedFileId: fileId,
          storageMutationId: mutationId,
        });
        await expectStorageBytes(targetKey, newBytes);
        await expectStorageMissing(backupKey);
      },
    };
  };

const prepareFileMoveFixture = async (): Promise<BoundaryFixture> => {
  const user = await createUser();
  const sourceFolder = await db
    .insertInto("Folder")
    .values({ ownerUserId: user.id, name: "Source" })
    .returningAll()
    .executeTakeFirstOrThrow();
  const destinationFolder = await db
    .insertInto("Folder")
    .values({ ownerUserId: user.id, name: "Destination" })
    .returningAll()
    .executeTakeFirstOrThrow();
  const fileId = randomUUID();
  const bytes = Buffer.from(`file-move-${fileId}`);
  const checksum = checksumOf(bytes);
  const sourceKey = `files/${user.storageId}/Source/move.bin`;
  const targetKey = `files/${user.storageId}/Destination/move.bin`;
  await mkdir(path.dirname(storagePath(sourceKey)), { recursive: true });
  await writeFile(storagePath(sourceKey), bytes);
  await db
    .insertInto("File")
    .values({
      id: fileId,
      ownerUserId: user.id,
      folderId: sourceFolder.id,
      originalName: "move.bin",
      storageKey: sourceKey,
      mimeType: "application/octet-stream",
      sizeBytes: BigInt(bytes.length),
      contentChecksum: checksum,
    })
    .execute();
  const prepared = await prepareStorageMutation({
    kind: "file_move",
    ownerUserId: user.id,
    idempotencyKey: randomUUID(),
    requestHash: randomUUID(),
    intentJson: intent([
      {
        action: "update",
        entityType: "file",
        entityId: fileId,
        preRevision: 0,
        data: { folderId: destinationFolder.id, storageKey: targetKey },
      },
    ]) as unknown as JsonValue,
    steps: [
      {
        action: "rename",
        sourceKey,
        targetKey,
        expectedNodeType: "file",
        expectedSizeBytes: BigInt(bytes.length),
        expectedChecksum: checksum,
      },
    ],
    entities: [
      {
        entityType: "file",
        entityId: fileId,
        preRevision: 0,
        postRevision: 1,
        beforeJson: { folderId: sourceFolder.id, storageKey: sourceKey },
        afterJson: { folderId: destinationFolder.id, storageKey: targetKey },
      },
    ],
  });
  const assertMoved = async () => {
    await expect(
      db
        .selectFrom("File")
        .selectAll()
        .where("id", "=", fileId)
        .executeTakeFirstOrThrow(),
    ).resolves.toMatchObject({
      folderId: destinationFolder.id,
      storageKey: targetKey,
      storageRevision: 1,
    });
    await expectStorageMissing(sourceKey);
    await expectStorageBytes(targetKey, bytes);
  };
  return {
    mutation: prepared.mutation,
    assertInterrupted: assertMoved,
    assertRecovered: assertMoved,
  };
};

const prepareFolderTreeMoveFixture = async (): Promise<BoundaryFixture> => {
  const user = await createUser();
  const sourceParent = await db
    .insertInto("Folder")
    .values({ ownerUserId: user.id, name: "Source" })
    .returningAll()
    .executeTakeFirstOrThrow();
  const destinationParent = await db
    .insertInto("Folder")
    .values({ ownerUserId: user.id, name: "Destination" })
    .returningAll()
    .executeTakeFirstOrThrow();
  const movedFolder = await db
    .insertInto("Folder")
    .values({ ownerUserId: user.id, parentId: sourceParent.id, name: "Tree" })
    .returningAll()
    .executeTakeFirstOrThrow();
  const fileId = randomUUID();
  const bytes = Buffer.from(`folder-tree-${fileId}`);
  const checksum = checksumOf(bytes);
  const sourceKey = `files/${user.storageId}/Source/Tree`;
  const targetKey = `files/${user.storageId}/Destination/Tree`;
  const oldFileKey = `${sourceKey}/child.bin`;
  const newFileKey = `${targetKey}/child.bin`;
  await mkdir(storagePath(sourceKey), { recursive: true });
  await writeFile(storagePath(oldFileKey), bytes);
  await db
    .insertInto("File")
    .values({
      id: fileId,
      ownerUserId: user.id,
      folderId: movedFolder.id,
      originalName: "child.bin",
      storageKey: oldFileKey,
      mimeType: "application/octet-stream",
      sizeBytes: BigInt(bytes.length),
      contentChecksum: checksum,
    })
    .execute();
  const treeDigest = calculateCapturedTreeManifestDigest([
    {
      kind: "file",
      relativeKey: "child.bin",
      sizeBytes: BigInt(bytes.length),
      checksum,
    },
  ]);
  const prepared = await prepareStorageMutation({
    kind: "folder_move",
    ownerUserId: user.id,
    idempotencyKey: randomUUID(),
    requestHash: randomUUID(),
    intentJson: intent([
      {
        action: "update",
        entityType: "folder",
        entityId: movedFolder.id,
        preRevision: 0,
        data: { parentId: destinationParent.id },
      },
      {
        action: "update",
        entityType: "file",
        entityId: fileId,
        preRevision: 0,
        data: { storageKey: newFileKey },
      },
    ]) as unknown as JsonValue,
    steps: [
      {
        action: "rename",
        sourceKey,
        targetKey,
        expectedNodeType: "directory",
        treeManifestDigest: treeDigest,
      },
    ],
    entities: [
      {
        entityType: "folder",
        entityId: movedFolder.id,
        preRevision: 0,
        postRevision: 1,
        beforeJson: { parentId: sourceParent.id },
        afterJson: { parentId: destinationParent.id },
      },
      {
        entityType: "file",
        entityId: fileId,
        preRevision: 0,
        postRevision: 1,
        beforeJson: { storageKey: oldFileKey },
        afterJson: { storageKey: newFileKey },
      },
      {
        entityType: "folder",
        entityId: destinationParent.id,
        preRevision: 0,
        postRevision: 0,
        beforeJson: null,
        afterJson: null,
      },
    ],
  });
  const assertMoved = async () => {
    await expect(
      db
        .selectFrom("Folder")
        .selectAll()
        .where("id", "=", movedFolder.id)
        .executeTakeFirstOrThrow(),
    ).resolves.toMatchObject({
      parentId: destinationParent.id,
      storageRevision: 1,
    });
    await expect(
      db
        .selectFrom("File")
        .selectAll()
        .where("id", "=", fileId)
        .executeTakeFirstOrThrow(),
    ).resolves.toMatchObject({
      storageKey: newFileKey,
      storageRevision: 1,
    });
    await expectStorageMissing(sourceKey);
    await expectStorageBytes(newFileKey, bytes);
  };
  return {
    mutation: prepared.mutation,
    assertInterrupted: assertMoved,
    assertRecovered: assertMoved,
  };
};

const prepareFilePurgeFixture = async (): Promise<BoundaryFixture> => {
  const user = await createUser();
  const folder = await db
    .insertInto("Folder")
    .values({ ownerUserId: user.id, name: "Files", isFilesRoot: true })
    .returningAll()
    .executeTakeFirstOrThrow();
  const fileId = randomUUID();
  const mutationId = randomUUID();
  const bytes = Buffer.from(`purge-${fileId}`);
  const checksum = checksumOf(bytes);
  const sourceKey = `.trash/${user.storageId}/files/purge-${fileId}.bin`;
  const quarantineKey = `tmp/quarantine/${mutationId}/blob`;
  await mkdir(path.dirname(storagePath(sourceKey)), { recursive: true });
  await writeFile(storagePath(sourceKey), bytes);
  await db
    .insertInto("File")
    .values({
      id: fileId,
      ownerUserId: user.id,
      folderId: folder.id,
      originalName: "purge.bin",
      storageKey: sourceKey,
      mimeType: "application/octet-stream",
      sizeBytes: BigInt(bytes.length),
      contentChecksum: checksum,
      deletedAt: new Date("2030-07-01T00:00:00.000Z"),
    })
    .execute();
  const prepared = await prepareStorageMutation({
    id: mutationId,
    kind: "file_purge",
    ownerUserId: user.id,
    idempotencyKey: randomUUID(),
    requestHash: randomUUID(),
    intentJson: intent([
      {
        action: "delete",
        entityType: "file",
        entityId: fileId,
        preRevision: 0,
      },
    ]) as unknown as JsonValue,
    steps: [
      {
        action: "rename",
        sourceKey,
        targetKey: quarantineKey,
        expectedNodeType: "file",
        expectedSizeBytes: BigInt(bytes.length),
        expectedChecksum: checksum,
      },
      {
        action: "delete_file",
        targetKey: quarantineKey,
        expectedNodeType: "file",
        expectedSizeBytes: BigInt(bytes.length),
        expectedChecksum: checksum,
      },
    ],
    entities: [
      {
        entityType: "file",
        entityId: fileId,
        preRevision: 0,
        postRevision: 1,
        beforeJson: { storageKey: sourceKey },
        afterJson: null,
      },
    ],
  });
  const assertPurged = async () => {
    await expect(
      db
        .selectFrom("File")
        .selectAll()
        .where("id", "=", fileId)
        .executeTakeFirst(),
    ).resolves.toBeUndefined();
    await expectStorageMissing(sourceKey);
    await expectStorageMissing(quarantineKey);
  };
  return {
    mutation: prepared.mutation,
    assertInterrupted: async () => {
      await assertPurged();
      await expect(
        db
          .selectFrom("StorageMutationStep")
          .select("status")
          .where("id", "=", prepared.mutation.steps[1]!.id)
          .executeTakeFirstOrThrow(),
      ).resolves.toEqual({ status: "pending" });
    },
    assertRecovered: assertPurged,
  };
};

const prepareGeneratedReplacementFixture = async (
  entityType: "derivative" | "archive",
): Promise<BoundaryFixture> => {
  const user = await createUser();
  const mutationId = randomUUID();
  const oldBytes = Buffer.from(`old-${entityType}-${mutationId}`);
  const newBytes = Buffer.from(`new-${entityType}-${mutationId}`);
  const oldChecksum = checksumOf(oldBytes);
  const newChecksum = checksumOf(newBytes);
  let entityId: string;
  let kind: "derivative_publish" | "archive_publish";
  let targetKey: string;
  if (entityType === "derivative") {
    const folder = await db
      .insertInto("Folder")
      .values({ ownerUserId: user.id, name: "Files", isFilesRoot: true })
      .returningAll()
      .executeTakeFirstOrThrow();
    const file = await db
      .insertInto("File")
      .values({
        ownerUserId: user.id,
        folderId: folder.id,
        originalName: "source.bin",
        storageKey: `files/${user.storageId}/source.bin`,
        mimeType: "application/octet-stream",
        sizeBytes: 1n,
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    const derivative = await db
      .insertInto("MediaDerivative")
      .values({
        fileId: file.id,
        kind: "preview",
        profile: "boundary",
        status: "processing",
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    entityId = derivative.id;
    kind = "derivative_publish";
    targetKey = `derivatives/${user.id}/${file.id}/boundary.bin`;
  } else {
    const archive = await db
      .insertInto("ZipArchive")
      .values({
        userId: user.id,
        contentKey: randomUUID(),
        idsJson: toJson({ fileIds: [], folderIds: [] }),
        status: "processing",
        expiresAt: new Date("2030-08-01T00:00:00.000Z"),
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    entityId = archive.id;
    kind = "archive_publish";
    targetKey = `archives/${archive.id}.zip`;
  }
  const sourceKey = `tmp/${entityType}s/${entityId}.tmp`;
  const incomingKey = `tmp/incoming/${mutationId}/${path.posix.basename(targetKey)}`;
  const backupKey = `tmp/backup/${mutationId}/${path.posix.basename(targetKey)}`;
  await mkdir(path.dirname(storagePath(sourceKey)), { recursive: true });
  await mkdir(path.dirname(storagePath(targetKey)), { recursive: true });
  await writeFile(storagePath(sourceKey), newBytes);
  await writeFile(storagePath(targetKey), oldBytes);
  const metadata: Record<string, string | number | boolean | null> =
    entityType === "derivative"
      ? {
          status: "ready",
          storageKey: targetKey,
          mimeType: "application/octet-stream",
          sizeBytes: String(newBytes.length),
          width: null,
          height: null,
          durationSeconds: null,
          videoCodec: null,
          audioCodec: null,
          error: null,
          generatedAt: "2030-07-28T12:00:00.000Z",
        }
      : {
          status: "ready",
          storageKey: targetKey,
          fileName: "boundary.zip",
          sizeBytes: String(newBytes.length),
          fileCount: 0,
          error: null,
        };
  const prepared = await prepareStorageMutation({
    id: mutationId,
    kind,
    ownerUserId: user.id,
    idempotencyKey: randomUUID(),
    requestHash: randomUUID(),
    intentJson: intent([
      {
        action: "update",
        entityType,
        entityId,
        preRevision: 0,
        data: metadata,
      },
    ]) as unknown as JsonValue,
    steps: [
      {
        action: "rename",
        sourceKey,
        targetKey: incomingKey,
        expectedNodeType: "file",
        expectedSizeBytes: BigInt(newBytes.length),
        expectedChecksum: newChecksum,
      },
      {
        action: "rename",
        sourceKey: targetKey,
        targetKey: backupKey,
        expectedNodeType: "file",
        expectedSizeBytes: BigInt(oldBytes.length),
        expectedChecksum: oldChecksum,
      },
      {
        action: "rename",
        sourceKey: incomingKey,
        targetKey,
        expectedNodeType: "file",
        expectedSizeBytes: BigInt(newBytes.length),
        expectedChecksum: newChecksum,
      },
      {
        action: "delete_file",
        targetKey: backupKey,
        expectedNodeType: "file",
        expectedSizeBytes: BigInt(oldBytes.length),
        expectedChecksum: oldChecksum,
      },
    ],
    entities: [
      {
        entityType,
        entityId,
        preRevision: 0,
        postRevision: 1,
        beforeJson: { status: "processing" },
        afterJson: metadata,
      },
    ],
  });
  const assertPublished = async () => {
    const record =
      entityType === "derivative"
        ? await db
            .selectFrom("MediaDerivative")
            .selectAll()
            .where("id", "=", entityId)
            .executeTakeFirstOrThrow()
        : await db
            .selectFrom("ZipArchive")
            .selectAll()
            .where("id", "=", entityId)
            .executeTakeFirstOrThrow();
    expect(record).toMatchObject({
      status: "ready",
      storageKey: targetKey,
      storageRevision: 1,
    });
    await expectStorageBytes(targetKey, newBytes);
    await expectStorageMissing(sourceKey);
    await expectStorageMissing(incomingKey);
    await expectStorageMissing(backupKey);
  };
  return {
    mutation: prepared.mutation,
    assertInterrupted: assertPublished,
    assertRecovered: assertPublished,
  };
};

const prepareBoundaryFixture = async (
  family: ExecutorFamily,
): Promise<BoundaryFixture> => {
  switch (family) {
    case "ordinary upload create":
      return prepareOrdinaryUploadCreateFixture();
    case "resumable upload replace":
      return prepareResumableUploadReplaceFixture();
    case "file move":
      return prepareFileMoveFixture();
    case "folder tree move":
      return prepareFolderTreeMoveFixture();
    case "file purge":
      return prepareFilePurgeFixture();
    case "derivative replacement":
      return prepareGeneratedReplacementFixture("derivative");
    case "archive replacement":
      return prepareGeneratedReplacementFixture("archive");
  }
};

beforeAll(async () => {
  assertTestIsolation();
  await mkdir(storageRoot(), { recursive: true });
});

beforeEach(async () => {
  assertTestIsolation();
  await db.deleteFrom("StorageMutation").execute();
  await db.deleteFrom("User").execute();
  for (const entry of await (
    await import("node:fs/promises")
  ).readdir(storageRoot())) {
    await rm(path.join(storageRoot(), entry), { recursive: true, force: true });
  }
});

afterAll(async () => {
  await db.destroy();
});

describe("STO-02 durable PostgreSQL protocol", () => {
  it("leaves a fresh upload to the request about to run it", async () => {
    const fixture = await prepareOrdinaryUploadCreateFixture();
    await recoverStorageMutations({ storagePaths: storagePaths() });
    await execute(fixture.mutation);
    await fixture.assertRecovered();
  });
  it("keeps an upload receipt when the worker finishes a prepared upload", async () => {
    const fixture = await prepareOrdinaryUploadCreateFixture();
    const receipt = fixture.mutation.resultJson;
    expect(receipt).toEqual({ file: { id: expect.any(String) } });
    expect(
      await countRows(
        db
          .selectFrom("File")
          .where("ownerUserId", "=", fixture.mutation.ownerUserId),
      ),
    ).toBe(0);
    await passPreparedGrace(fixture.mutation.id);
    await recoverStorageMutations({ storagePaths: storagePaths() });
    await fixture.assertRecovered();
    await expect(
      db
        .selectFrom("StorageMutation")
        .select(["status", "resultJson"])
        .where("id", "=", fixture.mutation.id)
        .executeTakeFirstOrThrow(),
    ).resolves.toEqual({ status: "succeeded", resultJson: receipt });
  });
  it("keeps the isolated trash-root partial unique index installed", async () => {
    const rows = (
      await sql<{ indexdef: string }>`
      SELECT indexdef
      FROM pg_indexes
      WHERE schemaname = current_schema()
        AND indexname = 'TrashEntry_isolated_storageRootKey_key'
    `.execute(db)
    ).rows;
    expect(rows).toHaveLength(1);
    expect(rows[0]!.indexdef).toContain("UNIQUE INDEX");
    expect(rows[0]!.indexdef).toContain('"storageRootKey"');
    expect(rows[0]!.indexdef).toContain('"layoutVersion"');
    expect(rows[0]!.indexdef).toContain("isolated");
  });

  it("bulk-commits generated metadata with null casts under a non-UTC session", async () => {
    const user = await createUser();
    const folder = await db
      .insertInto("Folder")
      .values({ ownerUserId: user.id, name: "Files", isFilesRoot: true })
      .returningAll()
      .executeTakeFirstOrThrow();
    const file = await db
      .insertInto("File")
      .values({
        ownerUserId: user.id,
        folderId: folder.id,
        originalName: "source.bin",
        storageKey: `files/${user.storageId}/source.bin`,
        mimeType: "application/octet-stream",
        sizeBytes: 1n,
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    const derivative = await db
      .insertInto("MediaDerivative")
      .values({
        fileId: file.id,
        kind: "preview",
        profile: "test",
        status: "processing",
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    const archive = await db
      .insertInto("ZipArchive")
      .values({
        userId: user.id,
        contentKey: randomUUID(),
        idsJson: toJson([]),
        status: "building",
        expiresAt: new Date("2030-08-01T00:00:00.000Z"),
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    const generatedAt = "2030-07-20T12:34:56.789Z";
    const operations: StorageMetadataOperation[] = [
      {
        action: "update",
        entityType: "derivative",
        entityId: derivative.id,
        preRevision: 0,
        data: {
          status: "ready",
          storageKey: `derivatives/${user.id}/preview.mp4`,
          mimeType: "video/mp4",
          sizeBytes: "123",
          width: 1280,
          height: 720,
          durationSeconds: 12.5,
          videoCodec: "h264",
          audioCodec: null,
          error: null,
          generatedAt,
        },
      },
      {
        action: "update",
        entityType: "archive",
        entityId: archive.id,
        preRevision: 0,
        data: {
          status: "ready",
          storageKey: `archives/${user.id}/bundle.zip`,
          fileName: "bundle.zip",
          sizeBytes: "456",
          fileCount: 2,
          error: null,
        },
      },
    ];
    const prepared = await prepareStorageMutation({
      kind: "derivative_publish",
      ownerUserId: user.id,
      idempotencyKey: randomUUID(),
      requestHash: randomUUID(),
      intentJson: intent(operations) as unknown as JsonValue,
      steps: [],
    });

    await execute(prepared.mutation, {
      beforeMetadata: (tx) =>
        sql`SET LOCAL TIME ZONE 'Pacific/Auckland'`.execute(tx),
    });

    await expect(
      db
        .selectFrom("MediaDerivative")
        .selectAll()
        .where("id", "=", derivative.id)
        .executeTakeFirstOrThrow(),
    ).resolves.toMatchObject({
      status: "ready",
      sizeBytes: 123n,
      width: 1280,
      height: 720,
      durationSeconds: 12.5,
      videoCodec: "h264",
      audioCodec: null,
      error: null,
      generatedAt: new Date(generatedAt),
      storageRevision: 1,
    });
    await expect(
      db
        .selectFrom("ZipArchive")
        .selectAll()
        .where("id", "=", archive.id)
        .executeTakeFirstOrThrow(),
    ).resolves.toMatchObject({
      status: "ready",
      fileName: "bundle.zip",
      sizeBytes: 456n,
      fileCount: 2,
      error: null,
      storageRevision: 1,
    });
  });

  it("rolls back every delete and child link when one revision is stale", async () => {
    const user = await createUser();
    const parent = await db
      .insertInto("Folder")
      .values({ ownerUserId: user.id, name: "Parent" })
      .returningAll()
      .executeTakeFirstOrThrow();
    const child = await db
      .insertInto("Folder")
      .values({ ownerUserId: user.id, name: "Child", parentId: parent.id })
      .returningAll()
      .executeTakeFirstOrThrow();
    const sibling = await db
      .insertInto("Folder")
      .values({ ownerUserId: user.id, name: "Sibling" })
      .returningAll()
      .executeTakeFirstOrThrow();
    const files = await Promise.all(
      ["First", "Second"].map((name) =>
        db
          .insertInto("File")
          .values({
            ownerUserId: user.id,
            folderId: parent.id,
            originalName: name,
            storageKey: randomUUID(),
            mimeType: "text/plain",
            sizeBytes: 1,
          })
          .returningAll()
          .executeTakeFirstOrThrow(),
      ),
    );
    const remove = (entityType: "file" | "folder", ids: string[]) =>
      getDb()
        .transaction()
        .execute((tx) =>
          applyStorageMutationIntentMetadata(
            tx,
            intent(
              ids.map((entityId, index) => ({
                action: "delete",
                entityType,
                entityId,
                preRevision: index,
              })),
            ),
          ),
        );
    await expect(
      remove(
        "file",
        files.map(({ id }) => id),
      ),
    ).rejects.toThrow("Metadata delete CAS failed");
    expect(
      await countRows(db.selectFrom("File").where("ownerUserId", "=", user.id)),
    ).toBe(2);
    expect(
      (
        await db
          .selectFrom("User")
          .selectAll()
          .where("id", "=", user.id)
          .executeTakeFirstOrThrow()
      ).committedStorageBytes,
    ).toBe(2n);
    await expect(remove("folder", [parent.id, sibling.id])).rejects.toThrow(
      "Metadata delete CAS failed",
    );
    expect(
      (
        await db
          .selectFrom("Folder")
          .selectAll()
          .where("id", "=", child.id)
          .executeTakeFirstOrThrow()
      ).parentId,
    ).toBe(parent.id);
    expect(
      await countRows(
        db.selectFrom("Folder").where("ownerUserId", "=", user.id),
      ),
    ).toBe(3);
    expect(
      (
        await db
          .selectFrom("File")
          .selectAll()
          .where("ownerUserId", "=", user.id)
          .execute()
      ).every((file) => file.folderId === parent.id),
    ).toBe(true);
    await getDb()
      .transaction()
      .execute((tx) =>
        applyStorageMutationIntentMetadata(
          tx,
          intent(
            [parent.id, sibling.id].map((entityId) => ({
              action: "delete",
              entityType: "folder",
              entityId,
              preRevision: 0,
            })),
          ),
        ),
      );
    expect(
      (
        await db
          .selectFrom("Folder")
          .selectAll()
          .where("id", "=", child.id)
          .executeTakeFirstOrThrow()
      ).parentId,
    ).toBeNull();
    expect(
      await countRows(
        db
          .selectFrom("File")
          .where("ownerUserId", "=", user.id)
          .where("folderId", "is", null),
      ),
    ).toBe(2);
    expect(
      (
        await db
          .selectFrom("User")
          .selectAll()
          .where("id", "=", user.id)
          .executeTakeFirstOrThrow()
      ).committedStorageBytes,
    ).toBe(2n);
  });

  it("serializes same-owner namespace plans while unrelated owners proceed", async () => {
    const [firstUser, secondUser] = await Promise.all([
      createUser(),
      createUser(),
    ]);
    const [firstRoot, secondRoot] = await Promise.all([
      db
        .insertInto("Folder")
        .values({ ownerUserId: firstUser.id, name: "Files", isFilesRoot: true })
        .returningAll()
        .executeTakeFirstOrThrow(),
      db
        .insertInto("Folder")
        .values({
          ownerUserId: secondUser.id,
          name: "Files",
          isFilesRoot: true,
        })
        .returningAll()
        .executeTakeFirstOrThrow(),
    ]);
    const prepareCreate = (
      userId: string,
      storageId: string,
      folderId: string,
      name: string,
    ) =>
      prepareStorageMutation({
        kind: "upload_create",
        ownerUserId: userId,
        idempotencyKey: randomUUID(),
        requestHash: randomUUID(),
        intentJson: intent([
          {
            action: "create_file",
            data: {
              id: randomUUID(),
              ownerUserId: userId,
              folderId,
              originalName: name,
              storageKey: `files/${storageId}/${randomUUID()}.bin`,
              mimeType: "application/octet-stream",
              sizeBytes: "1",
              contentChecksum: null,
            },
          },
        ]) as unknown as JsonValue,
        steps: [],
      });

    const sameOwner = await Promise.allSettled([
      prepareCreate(
        firstUser.id,
        firstUser.storageId,
        firstRoot.id,
        "same.bin",
      ),
      prepareCreate(
        firstUser.id,
        firstUser.storageId,
        firstRoot.id,
        "same.bin",
      ),
    ]);
    expect(
      sameOwner.filter((result) => result.status === "fulfilled"),
    ).toHaveLength(1);
    expect(
      sameOwner.filter((result) => result.status === "rejected"),
    ).toHaveLength(1);

    const otherOwner = await prepareCreate(
      secondUser.id,
      secondUser.storageId,
      secondRoot.id,
      "same.bin",
    );
    expect(otherOwner.replayed).toBe(false);
  });

  it("takes over expired leases and rejects a stale fencing token", async () => {
    const user = await createUser();
    const prepared = await prepareStorageMutation({
      kind: "file_rename",
      ownerUserId: user.id,
      idempotencyKey: randomUUID(),
      requestHash: randomUUID(),
      intentJson: intent([]) as unknown as JsonValue,
      steps: [],
    });
    const now = new Date();
    const first = await claimStorageMutation({
      id: prepared.mutation.id,
      leaseOwner: "executor-a",
      now,
      leaseMs: 1_000,
    });
    expect(first?.leaseToken).toBe(1n);
    await expect(
      claimStorageMutation({
        id: prepared.mutation.id,
        leaseOwner: "executor-b",
        now: new Date(now.getTime() + 500),
      }),
    ).resolves.toBeNull();
    const second = await claimStorageMutation({
      id: prepared.mutation.id,
      leaseOwner: "executor-b",
      now: new Date(now.getTime() + 2_000),
    });
    expect(second?.leaseToken).toBe(2n);
    await expect(
      renewStorageMutationLease({
        id: prepared.mutation.id,
        leaseOwner: "executor-a",
        leaseToken: first!.leaseToken,
      }),
    ).rejects.toBeInstanceOf(StorageMutationFenceError);
  });

  it("wakes the worker once a handed-off move is committed", async () => {
    const user = await createUser();
    const listener = new Client({
      connectionString: inject("postgresDatabaseUrl"),
    });
    await listener.connect();
    try {
      await listener.query(`LISTEN ${STORAGE_MUTATION_READY_CHANNEL}`);
      const heard = new Promise<void>((resolve) =>
        listener.once("notification", () => resolve()),
      );
      await prepareStorageMutationParent({
        kind: "batch_move",
        ownerUserId: user.id,
        idempotencyKey: randomUUID(),
        requestHash: randomUUID(),
        intentJson: { version: 1, metadataOperations: [], items: [] },
        handOffToWorker: true,
      });
      await heard;
    } finally {
      await listener.end();
    }
  });

  it("names when a waiting mutation can run again", async () => {
    const user = await createUser();
    await expect(nextStorageMutationDueAt(["file_rename"])).resolves.toBeNull();
    const prepared = await prepareStorageMutation({
      kind: "file_rename",
      ownerUserId: user.id,
      idempotencyKey: randomUUID(),
      requestHash: randomUUID(),
      intentJson: intent([]) as unknown as JsonValue,
      steps: [],
    });
    const id = prepared.mutation.id;
    const { updatedAt } = await db
      .selectFrom("StorageMutation")
      .selectAll()
      .where("id", "=", id)
      .executeTakeFirstOrThrow();
    // Left to the request that prepared it until a lease would run out.
    await expect(nextStorageMutationDueAt(["file_rename"])).resolves.toEqual(
      new Date(updatedAt.getTime() + 30_000),
    );
    await expect(nextStorageMutationDueAt(["file_move"])).resolves.toBeNull();

    const claimed = await claimStorageMutation({
      id,
      leaseOwner: "executor",
      leaseMs: 5_000,
    });
    await expect(nextStorageMutationDueAt(["file_rename"])).resolves.toEqual(
      (
        await db
          .selectFrom("StorageMutation")
          .selectAll()
          .where("id", "=", id)
          .executeTakeFirstOrThrow()
      ).leaseExpiresAt,
    );

    await retryStorageMutation({
      mutationId: id,
      leaseOwner: "executor",
      leaseToken: claimed!.leaseToken,
      error: "busy",
    });
    await expect(nextStorageMutationDueAt(["file_rename"])).resolves.toEqual(
      (
        await db
          .selectFrom("StorageMutation")
          .selectAll()
          .where("id", "=", id)
          .executeTakeFirstOrThrow()
      ).nextAttemptAt,
    );
  });

  it("claims disjoint same-owner moves while serializing overlapping moves", async () => {
    const user = await createUser();
    const prepare = (entityId: string) =>
      prepareStorageMutationParent({
        kind: "batch_move",
        ownerUserId: user.id,
        idempotencyKey: randomUUID(),
        requestHash: randomUUID(),
        intentJson: { version: 1, metadataOperations: [], items: [] },
        resourceKeys: [],
        entities: [
          {
            entityType: "file",
            entityId,
            preRevision: -1,
            postRevision: -1,
          },
        ],
      });
    const [first, second, overlapping] = await Promise.all([
      prepare("file-a"),
      prepare("file-b"),
      prepare("file-a"),
    ]);

    const claims = await Promise.all([
      claimStorageMutation({
        id: first.mutation.id,
        leaseOwner: "move-worker",
        resourceKeys: ["file:file-a"],
      }),
      claimStorageMutation({
        id: second.mutation.id,
        leaseOwner: "move-worker",
        resourceKeys: ["file:file-b"],
      }),
    ]);

    expect(claims.every(Boolean)).toBe(true);
    await expect(
      claimStorageMutation({
        id: overlapping.mutation.id,
        leaseOwner: "move-worker",
        resourceKeys: ["file:file-a"],
      }),
    ).resolves.toBeNull();
  });

  it("serializes global recovery against every owner mutation", async () => {
    const firstUser = await createUser();
    const secondUser = await createUser();
    const global = await prepareStorageMutation({
      kind: "legacy_recovery",
      ownerUserId: firstUser.id,
      idempotencyKey: randomUUID(),
      requestHash: randomUUID(),
      intentJson: intent([]) as unknown as JsonValue,
      resourceKeys: ["storage:global-recovery"],
      steps: [],
    });

    await expect(
      prepareStorageMutation({
        kind: "file_move",
        ownerUserId: secondUser.id,
        idempotencyKey: randomUUID(),
        requestHash: randomUUID(),
        intentJson: intent([]) as unknown as JsonValue,
        steps: [],
      }),
    ).rejects.toMatchObject({
      code: "STORAGE_RECOVERY_REQUIRED",
      mutationId: global.mutation.id,
    });

    await db
      .deleteFrom("StorageMutation")
      .where("id", "=", global.mutation.id)
      .returning("id")
      .executeTakeFirstOrThrow();
    const owner = await prepareStorageMutation({
      kind: "file_move",
      ownerUserId: secondUser.id,
      idempotencyKey: randomUUID(),
      requestHash: randomUUID(),
      intentJson: intent([]) as unknown as JsonValue,
      steps: [],
    });
    await expect(
      prepareStorageMutation({
        kind: "legacy_recovery",
        ownerUserId: firstUser.id,
        idempotencyKey: randomUUID(),
        requestHash: randomUUID(),
        intentJson: intent([]) as unknown as JsonValue,
        resourceKeys: ["storage:global-recovery"],
        steps: [],
      }),
    ).rejects.toMatchObject({
      code: "STORAGE_RECOVERY_REQUIRED",
      mutationId: owner.mutation.id,
    });
  });

  it("rejects stale step and parent-result writes after lease takeover", async () => {
    const user = await createUser();
    const parent = await prepareStorageMutationParent({
      kind: "batch_move",
      ownerUserId: user.id,
      idempotencyKey: randomUUID(),
      requestHash: randomUUID(),
      intentJson: { version: 1, metadataOperations: [], items: [] },
    });
    const stepMutation = await prepareStorageMutation({
      kind: "file_rename",
      ownerUserId: user.id,
      idempotencyKey: randomUUID(),
      requestHash: randomUUID(),
      intentJson: intent([]) as unknown as JsonValue,
      resourceKeys: [],
      steps: [
        {
          action: "mkdir",
          targetKey: `tmp/${randomUUID()}`,
          expectedNodeType: "directory",
        },
      ],
    });
    const base = new Date();
    const firstParent = await claimStorageMutation({
      id: parent.mutation.id,
      leaseOwner: "parent-a",
      now: base,
      leaseMs: 1_000,
    });
    const firstStep = await claimStorageMutation({
      id: stepMutation.mutation.id,
      leaseOwner: "step-a",
      now: base,
      leaseMs: 1_000,
    });
    await claimStorageMutation({
      id: parent.mutation.id,
      leaseOwner: "parent-b",
      now: new Date(base.getTime() + 2_000),
    });
    await claimStorageMutation({
      id: stepMutation.mutation.id,
      leaseOwner: "step-b",
      now: new Date(base.getTime() + 2_000),
    });

    await expect(
      recordStorageMutationParentChild({
        parentId: parent.mutation.id,
        leaseOwner: "parent-a",
        leaseToken: firstParent!.leaseToken,
        ordinal: 0,
        childId: null,
        result: { status: "stale" },
      }),
    ).rejects.toBeInstanceOf(StorageMutationFenceError);
    await expect(
      markStorageMutationStepsApplied({
        mutationId: stepMutation.mutation.id,
        stepIds: [stepMutation.mutation.steps[0]!.id],
        leaseOwner: "step-a",
        leaseToken: firstStep!.leaseToken,
      }),
    ).rejects.toBeInstanceOf(StorageMutationFenceError);

    await expect(
      db
        .selectFrom("StorageMutation")
        .select("resultJson")
        .where("id", "=", parent.mutation.id)
        .executeTakeFirstOrThrow(),
    ).resolves.toMatchObject({ resultJson: { children: [] } });
    await expect(
      db
        .selectFrom("StorageMutationStep")
        .select("status")
        .where("id", "=", stepMutation.mutation.steps[0]!.id)
        .executeTakeFirstOrThrow(),
    ).resolves.toEqual({ status: "pending" });
  });

  it("replays an identical idempotency key and rejects a changed request", async () => {
    const user = await createUser();
    const idempotencyKey = randomUUID();
    const first = await prepareStorageMutation({
      kind: "file_move",
      ownerUserId: user.id,
      idempotencyKey,
      requestHash: "hash-a",
      intentJson: intent([]) as unknown as JsonValue,
      steps: [],
    });
    const replay = await prepareStorageMutation({
      kind: "file_move",
      ownerUserId: user.id,
      idempotencyKey,
      requestHash: "hash-a",
      intentJson: intent([]) as unknown as JsonValue,
      steps: [],
    });
    expect(replay.replayed).toBe(true);
    expect(replay.mutation.id).toBe(first.mutation.id);
    await expect(
      prepareStorageMutation({
        kind: "file_move",
        ownerUserId: user.id,
        idempotencyKey,
        requestHash: "hash-b",
        intentJson: intent([]) as unknown as JsonValue,
        steps: [],
      }),
    ).rejects.toMatchObject({
      code: "STORAGE_IDEMPOTENCY_KEY_REUSED",
      status: 409,
    } satisfies Partial<StorageMutationConflictError>);
  });

  it("fails closed on a non-empty preexisting mkdir target", async () => {
    const user = await createUser();
    const targetKey = `files/${user.storageId}/collision`;
    const target = path.join(storageRoot(), ...targetKey.split("/"));
    await mkdir(target, { recursive: true });
    await writeFile(path.join(target, "orphan.bin"), "private");
    const prepared = await prepareStorageMutation({
      kind: "folder_create",
      ownerUserId: user.id,
      idempotencyKey: randomUUID(),
      requestHash: randomUUID(),
      intentJson: intent([]) as unknown as JsonValue,
      steps: [
        {
          action: "mkdir",
          targetKey,
          expectedNodeType: "directory",
          treeManifestDigest: EMPTY_TREE_MANIFEST_DIGEST,
        },
      ],
    });

    await expect(execute(prepared.mutation)).rejects.toBeInstanceOf(
      StorageMutationAmbiguityError,
    );
    await expect(
      db
        .selectFrom("StorageMutation")
        .selectAll()
        .where("id", "=", prepared.mutation.id)
        .executeTakeFirstOrThrow(),
    ).resolves.toMatchObject({ status: "recovery_required" });
    await expect(
      db
        .selectFrom("StorageMutationStep")
        .select(["attemptCount", "lastError"])
        .where("id", "=", prepared.mutation.steps[0]!.id)
        .executeTakeFirstOrThrow(),
    ).resolves.toMatchObject({
      attemptCount: 1,
      lastError: expect.any(String),
    });
    expect(
      await countRows(
        db
          .selectFrom("StorageMutationResource")
          .where("mutationId", "=", prepared.mutation.id)
          .where("releasedAt", "is", null),
      ),
    ).toBe(1);
    await expect(
      (await import("node:fs/promises")).readFile(
        path.join(target, "orphan.bin"),
        "utf8",
      ),
    ).resolves.toBe("private");
  });

  describe("permanent rejections and path-scoped ownership", () => {
    const setupOwner = async (storageLimitBytes: bigint | null = null) => {
      const user = await db
        .updateTable("User")
        .set({ storageLimitBytes })
        .where("id", "=", (await createUser()).id)
        .returningAll()
        .executeTakeFirstOrThrow();
      const root = await db
        .insertInto("Folder")
        .values({ ownerUserId: user.id, name: "Files", isFilesRoot: true })
        .returningAll()
        .executeTakeFirstOrThrow();
      return { user, root };
    };

    const prepareUpload = async ({
      owner,
      bytes,
      targetName = `${randomUUID()}.bin`,
      reservedBytes = BigInt(bytes.length),
    }: {
      owner: Awaited<ReturnType<typeof setupOwner>>;
      bytes: Buffer;
      targetName?: string;
      reservedBytes?: bigint | null;
    }) => {
      const fileId = randomUUID();
      const checksum = checksumOf(bytes);
      const sourceKey = `tmp/uploads/${fileId}.part`;
      const targetKey = `files/${owner.user.storageId}/${targetName}`;
      await mkdir(path.dirname(storagePath(sourceKey)), { recursive: true });
      await writeFile(storagePath(sourceKey), bytes);
      const prepared = await prepareStorageMutation({
        kind: "upload_create",
        ownerUserId: owner.user.id,
        idempotencyKey: randomUUID(),
        requestHash: randomUUID(),
        reservedBytes,
        intentJson: intent([
          {
            action: "assert_owner_quota",
            ownerUserId: owner.user.id,
            additionalBytes: String(bytes.length),
          },
          {
            action: "create_file",
            data: {
              id: fileId,
              ownerUserId: owner.user.id,
              folderId: owner.root.id,
              originalName: targetName,
              storageKey: targetKey,
              mimeType: "application/octet-stream",
              sizeBytes: String(bytes.length),
              contentChecksum: checksum,
            },
          },
        ]) as unknown as JsonValue,
        steps: [
          {
            action: "rename",
            sourceKey,
            targetKey,
            expectedNodeType: "file",
            expectedSizeBytes: BigInt(bytes.length),
            expectedChecksum: checksum,
          },
        ],
        entities: [
          {
            entityType: "file",
            entityId: fileId,
            preRevision: -1,
            postRevision: 0,
            beforeJson: null,
            afterJson: { storageKey: targetKey, contentChecksum: checksum },
          },
        ],
      });
      return { mutation: prepared.mutation, fileId, sourceKey, targetKey };
    };

    const expectAborted = async (mutationId: string) => {
      await expect(
        db
          .selectFrom("StorageMutation")
          .select(["status", "idempotencyKey", "reservedBytes"])
          .where("id", "=", mutationId)
          .executeTakeFirstOrThrow(),
      ).resolves.toEqual({
        status: "aborted",
        idempotencyKey: null,
        reservedBytes: null,
      });
      await expect(
        db
          .selectFrom("StorageMutationResource")
          .select("id")
          .where("mutationId", "=", mutationId)
          .where("releasedAt", "is", null)
          .execute(),
      ).resolves.toEqual([]);
    };

    it("rejects an over-quota reservation before taking any ownership", async () => {
      const owner = await setupOwner(5n);

      await expect(
        prepareUpload({ owner, bytes: Buffer.alloc(6) }),
      ).rejects.toMatchObject({
        code: "USER_STORAGE_QUOTA_EXCEEDED",
        status: 413,
      });
      expect(
        await countRows(
          db
            .selectFrom("StorageMutation")
            .where("ownerUserId", "=", owner.user.id),
        ),
      ).toBe(0);

      const exact = await prepareUpload({ owner, bytes: Buffer.alloc(5) });
      await execute(exact.mutation);
      await expect(
        db
          .selectFrom("File")
          .selectAll()
          .where("id", "=", exact.fileId)
          .executeTakeFirst(),
      ).resolves.toMatchObject({ sizeBytes: 5n });
    });

    it("counts concurrent in-flight reservations against the quota", async () => {
      const owner = await setupOwner(5n);
      const first = await prepareUpload({ owner, bytes: Buffer.alloc(3) });

      await expect(
        prepareUpload({ owner, bytes: Buffer.alloc(3) }),
      ).rejects.toBeInstanceOf(StorageMutationRejectedError);
      const second = await prepareUpload({ owner, bytes: Buffer.alloc(2) });
      await execute(first.mutation);
      await execute(second.mutation);
      await expect(
        db
          .selectFrom("File")
          .select(sql<bigint>`sum("sizeBytes")::bigint`.as("bytes"))
          .where("ownerUserId", "=", owner.user.id)
          .executeTakeFirstOrThrow(),
      ).resolves.toEqual({ bytes: 5n });
    });

    it("rolls back and aborts commit-time quota drift, then accepts the next upload", async () => {
      const owner = await setupOwner();
      const bytes = Buffer.from("over-quota");
      const upload = await prepareUpload({ owner, bytes });
      await db
        .updateTable("User")
        .set({ storageLimitBytes: 1n })
        .where("id", "=", owner.user.id)
        .returning("id")
        .executeTakeFirstOrThrow();

      await expect(execute(upload.mutation)).rejects.toMatchObject({
        code: "USER_STORAGE_QUOTA_EXCEEDED",
      });
      await expectAborted(upload.mutation.id);
      await expect(
        db
          .selectFrom("File")
          .selectAll()
          .where("id", "=", upload.fileId)
          .executeTakeFirst(),
      ).resolves.toBeUndefined();
      await expectStorageBytes(upload.sourceKey, bytes);
      await expectStorageMissing(upload.targetKey);

      await db
        .updateTable("User")
        .set({ storageLimitBytes: null })
        .where("id", "=", owner.user.id)
        .returning("id")
        .executeTakeFirstOrThrow();
      const next = await prepareUpload({ owner, bytes: Buffer.from("next") });
      await execute(next.mutation);
      await expect(
        db
          .selectFrom("StorageMutation")
          .select("status")
          .where("id", "=", next.mutation.id)
          .executeTakeFirstOrThrow(),
      ).resolves.toEqual({ status: "succeeded" });
    });

    // NTFS fits this name and reports longer ones as ENOENT. The 255-byte
    // name rule keeps them out before the journal there.
    it.skipIf(process.platform === "win32")(
      "aborts an overlong filesystem name instead of retrying it",
      async () => {
        const owner = await setupOwner();
        const bytes = Buffer.from("long-name");
        const upload = await prepareUpload({
          owner,
          bytes,
          targetName: `${"東京".repeat(50)}.txt`,
        });

        await expect(execute(upload.mutation)).rejects.toMatchObject({
          code: "STORAGE_PATH_TOO_LONG",
          status: 400,
        });
        await expectAborted(upload.mutation.id);
        await expectStorageBytes(upload.sourceKey, bytes);

        const next = await prepareUpload({ owner, bytes: Buffer.from("ok") });
        await execute(next.mutation);
      },
    );

    it("rolls back a transient pre-commit failure once attempts run out", async () => {
      const owner = await setupOwner();
      const bytes = Buffer.from("transient");
      const upload = await prepareUpload({ owner, bytes });
      await db
        .updateTable("StorageMutation")
        .set({ attemptCount: STORAGE_MUTATION_MAX_PRECOMMIT_ATTEMPTS - 1 })
        .where("id", "=", upload.mutation.id)
        .returning("id")
        .executeTakeFirstOrThrow();

      await expect(
        execute(upload.mutation, {
          beforeMetadata: async () => {
            throw new Error("database briefly unavailable");
          },
        }),
      ).rejects.toMatchObject({ code: "STORAGE_MUTATION_ABORTED" });
      await expectAborted(upload.mutation.id);
      await expectStorageBytes(upload.sourceKey, bytes);
      await expectStorageMissing(upload.targetKey);
    });

    it("keeps retrying a transient pre-commit failure below the attempt cap", async () => {
      const owner = await setupOwner();
      const upload = await prepareUpload({ owner, bytes: Buffer.from("x") });

      await expect(
        execute(upload.mutation, {
          beforeMetadata: async () => {
            throw new Error("database briefly unavailable");
          },
        }),
      ).rejects.toThrow("database briefly unavailable");
      await expect(
        db
          .selectFrom("StorageMutation")
          .select("status")
          .where("id", "=", upload.mutation.id)
          .executeTakeFirstOrThrow(),
      ).resolves.toEqual({ status: "retrying" });
    });

    it("lets worker recovery roll back an upload left behind by the old quota check", async () => {
      const owner = await setupOwner();
      const bytes = Buffer.from("stranded");
      const upload = await prepareUpload({ owner, bytes, reservedBytes: null });
      // State after the requeue migration: bytes promoted, step applied.
      await mkdir(path.dirname(storagePath(upload.targetKey)), {
        recursive: true,
      });
      await rename(
        storagePath(upload.sourceKey),
        storagePath(upload.targetKey),
      );
      await db
        .updateTable("StorageMutationStep")
        .set({ status: "applied", appliedAt: new Date() })
        .where("mutationId", "=", upload.mutation.id)
        .execute();
      await db
        .updateTable("StorageMutation")
        .set({ status: "retrying", nextAttemptAt: new Date(0) })
        .where("id", "=", upload.mutation.id)
        .returning("id")
        .executeTakeFirstOrThrow();
      await db
        .updateTable("User")
        .set({ storageLimitBytes: 1n })
        .where("id", "=", owner.user.id)
        .returning("id")
        .executeTakeFirstOrThrow();

      await recoverStorageMutations({ storagePaths: storagePaths() });

      await expectAborted(upload.mutation.id);
      await expectStorageBytes(upload.sourceKey, bytes);
      await expectStorageMissing(upload.targetKey);
    });

    it("locks only the touched paths, their ancestors, and their descendants", async () => {
      const owner = await setupOwner();
      const filesKey = `files/${owner.user.storageId}`;
      const folderRename = await prepareStorageMutation({
        kind: "folder_rename",
        ownerUserId: owner.user.id,
        idempotencyKey: randomUUID(),
        requestHash: randomUUID(),
        intentJson: intent([]) as unknown as JsonValue,
        steps: [
          {
            action: "rename",
            sourceKey: `${filesKey}/Photos`,
            targetKey: `${filesKey}/Pictures`,
            expectedNodeType: "directory",
            treeManifestDigest: EMPTY_TREE_MANIFEST_DIGEST,
          },
        ],
      });
      await expect(
        db
          .selectFrom("StorageMutationResource")
          .select("resourceKey")
          .where("mutationId", "=", folderRename.mutation.id)
          .orderBy("resourceKey")
          .execute(),
      ).resolves.toEqual([
        {
          resourceKey: storagePathResourceKey(
            owner.user.id,
            `${filesKey}/photos`,
          ),
        },
        {
          resourceKey: storagePathResourceKey(
            owner.user.id,
            `${filesKey}/pictures`,
          ),
        },
      ]);

      // An unrelated path and the account root stay writable.
      await prepareUpload({ owner, bytes: Buffer.from("root") });
      await prepareUpload({
        owner,
        bytes: Buffer.from("sibling"),
        targetName: "Documents/notes.txt",
      });
      // A descendant of a locked path conflicts.
      await expect(
        prepareUpload({
          owner,
          bytes: Buffer.from("inside"),
          targetName: "Photos/inside.jpg",
        }),
      ).rejects.toMatchObject({ code: "STORAGE_MUTATION_IN_PROGRESS" });
      // A mutation that names no path locks the account.
      await expect(
        prepareStorageMutation({
          kind: "file_purge",
          ownerUserId: owner.user.id,
          idempotencyKey: randomUUID(),
          requestHash: randomUUID(),
          intentJson: intent([]) as unknown as JsonValue,
          steps: [],
        }),
      ).rejects.toMatchObject({ code: "STORAGE_MUTATION_IN_PROGRESS" });
    });

    const resourceKeysOf = async (mutationId: string) =>
      (
        await db
          .selectFrom("StorageMutationResource")
          .select("resourceKey")
          .where("mutationId", "=", mutationId)
          .orderBy("resourceKey")
          .execute()
      ).map((row) => row.resourceKey);

    const prepareRename = (
      owner: Awaited<ReturnType<typeof setupOwner>>,
      sourceKey: string,
    ) =>
      prepareStorageMutation({
        kind: "folder_rename",
        ownerUserId: owner.user.id,
        idempotencyKey: randomUUID(),
        requestHash: randomUUID(),
        intentJson: intent([]) as unknown as JsonValue,
        steps: [
          {
            action: "rename",
            sourceKey,
            targetKey: `files/${owner.user.storageId}/${randomUUID()}`,
            expectedNodeType: "directory",
            treeManifestDigest: EMPTY_TREE_MANIFEST_DIGEST,
          },
        ],
      });

    const createTrashedFolder = async (
      owner: Awaited<ReturnType<typeof setupOwner>>,
      layoutVersion: "isolated" | "legacy",
    ) => {
      const folder = await db
        .insertInto("Folder")
        .values({
          ownerUserId: owner.user.id,
          parentId: owner.root.id,
          name: randomUUID(),
          deletedAt: new Date(),
        })
        .returningAll()
        .executeTakeFirstOrThrow();
      const storageRootKey = `.trash/${owner.user.storageId}/folders/${folder.id}`;
      const entry = await db
        .insertInto("TrashEntry")
        .values({
          ownerUserId: owner.user.id,
          rootKind: "folder",
          rootEntityId: folder.id,
          deletedAt: folder.deletedAt!,
          layoutVersion,
          storageRootKey: layoutVersion === "isolated" ? storageRootKey : null,
        })
        .returningAll()
        .executeTakeFirstOrThrow();
      await db
        .updateTable("Folder")
        .set({ trashEntryId: entry.id })
        .where("id", "=", folder.id)
        .returning("id")
        .executeTakeFirstOrThrow();
      return { folder, storageRootKey };
    };

    const prepareClearTrash = (
      owner: Awaited<ReturnType<typeof setupOwner>>,
      orderedItems: Array<{ id: string; kind: "file" | "folder" }>,
    ) =>
      prepareStorageMutationParent({
        kind: "clear_trash",
        ownerUserId: owner.user.id,
        idempotencyKey: `clear:${randomUUID()}`,
        requestHash: randomUUID(),
        intentJson: { version: 1, metadataOperations: [], orderedItems },
      });

    it("locks only the trashed items Empty trash will purge", async () => {
      const owner = await setupOwner();
      const trashed = await createTrashedFolder(owner, "isolated");
      const trashedFileKey = `.trash/${owner.user.storageId}/files/old.bin`;
      const trashedFile = await db
        .insertInto("File")
        .values({
          ownerUserId: owner.user.id,
          folderId: owner.root.id,
          originalName: "old.bin",
          storageKey: trashedFileKey,
          mimeType: "application/octet-stream",
          sizeBytes: 1n,
          deletedAt: new Date(),
        })
        .returningAll()
        .executeTakeFirstOrThrow();
      const parent = await prepareClearTrash(owner, [
        { id: trashedFile.id, kind: "file" },
        { id: trashed.folder.id, kind: "folder" },
      ]);

      await expect(resourceKeysOf(parent.mutation.id)).resolves.toEqual(
        [
          storagePathResourceKey(owner.user.id, trashed.storageRootKey),
          storagePathResourceKey(owner.user.id, trashedFileKey),
          `parent:${parent.mutation.id}`,
        ].sort(),
      );
      // Uploads and other folders stay writable while the trash empties.
      await prepareUpload({ owner, bytes: Buffer.from("still writable") });
      await prepareRename(owner, `files/${owner.user.storageId}/Elsewhere`);
      // A restore of an item being purged waits for the purge.
      await expect(
        prepareRename(owner, `${trashed.storageRootKey}/inside`),
      ).rejects.toMatchObject({ code: "STORAGE_MUTATION_IN_PROGRESS" });
    });

    it("locks the account to empty a folder in the legacy trash layout", async () => {
      const owner = await setupOwner();
      const trashed = await createTrashedFolder(owner, "legacy");
      const parent = await prepareClearTrash(owner, [
        { id: trashed.folder.id, kind: "folder" },
      ]);

      await expect(resourceKeysOf(parent.mutation.id)).resolves.toEqual([
        `owner:${owner.user.id}`,
        `parent:${parent.mutation.id}`,
      ]);
    });

    it("holds the original while its derivative publishes", async () => {
      const owner = await setupOwner();
      const originalKey = `files/${owner.user.storageId}/photo.jpg`;
      const publish = await prepareStorageMutation({
        kind: "derivative_publish",
        ownerUserId: owner.user.id,
        idempotencyKey: randomUUID(),
        requestHash: randomUUID(),
        intentJson: intent([]) as unknown as JsonValue,
        readStorageKeys: [originalKey],
        steps: [
          {
            action: "rename",
            sourceKey: `tmp/derivatives/${randomUUID()}.jpg.tmp`,
            targetKey: `derivatives/${owner.user.id}/file-1/thumb-480.jpg`,
            expectedNodeType: "file",
            expectedSizeBytes: 1n,
            expectedChecksum: checksumOf(Buffer.from("x")),
          },
        ],
      });

      await expect(resourceKeysOf(publish.mutation.id)).resolves.toContain(
        storagePathResourceKey(owner.user.id, originalKey),
      );
      await prepareUpload({ owner, bytes: Buffer.from("unrelated") });
      // Purging or moving the original waits until the publish commits.
      await expect(
        prepareStorageMutation({
          kind: "file_purge",
          ownerUserId: owner.user.id,
          idempotencyKey: randomUUID(),
          requestHash: randomUUID(),
          intentJson: intent([]) as unknown as JsonValue,
          steps: [
            {
              action: "rename",
              sourceKey: originalKey,
              targetKey: `tmp/quarantine/${randomUUID()}`,
              expectedNodeType: "file",
            },
          ],
        }),
      ).rejects.toMatchObject({ code: "STORAGE_MUTATION_IN_PROGRESS" });
    });

    it("blocks a path below an account-wide lock", async () => {
      const owner = await setupOwner();
      await prepareStorageMutation({
        kind: "file_purge",
        ownerUserId: owner.user.id,
        idempotencyKey: randomUUID(),
        requestHash: randomUUID(),
        intentJson: intent([]) as unknown as JsonValue,
        steps: [],
      });

      await expect(
        prepareUpload({ owner, bytes: Buffer.from("blocked") }),
      ).rejects.toMatchObject({ code: "STORAGE_MUTATION_IN_PROGRESS" });
    });
  });

  it("recovers an existing empty directory with a legacy manifest", async () => {
    const user = await createUser();
    const targetKey = `files/${user.storageId}/legacy-empty`;
    await mkdir(storagePath(targetKey), { recursive: true });
    const prepared = await prepareStorageMutation({
      kind: "folder_create",
      ownerUserId: user.id,
      idempotencyKey: randomUUID(),
      requestHash: randomUUID(),
      intentJson: intent([]) as unknown as JsonValue,
      steps: [
        {
          action: "mkdir",
          targetKey,
          expectedNodeType: "directory",
          treeManifestDigest: createHash("sha256").update("").digest("hex"),
        },
      ],
    });

    await execute(prepared.mutation);
    await expect(
      db
        .selectFrom("StorageMutation")
        .select("status")
        .where("id", "=", prepared.mutation.id)
        .executeTakeFirstOrThrow(),
    ).resolves.toEqual({ status: "succeeded" });
  });

  // A folder trash whose tree gained a file after the plan was fingerprinted.
  const prepareTrashOfChangedTree = async () => {
    const user = await createUser();
    const sourceKey = `files/${user.storageId}/captured`;
    const targetKey = `.trash/${user.storageId}/folders/captured`;
    const source = path.join(storageRoot(), ...sourceKey.split("/"));
    await mkdir(source, { recursive: true });
    const knownBytes = Buffer.from("known");
    await writeFile(path.join(source, "known.bin"), knownBytes);
    const capturedDigest = calculateCapturedTreeManifestDigest([
      {
        kind: "file",
        relativeKey: "known.bin",
        sizeBytes: BigInt(knownBytes.length),
        checksum: createHash("sha256").update(knownBytes).digest("hex"),
      },
    ]);
    await writeFile(path.join(source, "unexpected.bin"), "private");
    const prepared = await prepareStorageMutation({
      kind: "folder_trash",
      ownerUserId: user.id,
      idempotencyKey: randomUUID(),
      requestHash: randomUUID(),
      intentJson: intent([]) as unknown as JsonValue,
      steps: [
        {
          action: "rename",
          sourceKey,
          targetKey,
          expectedNodeType: "directory",
          treeManifestDigest: capturedDigest,
        },
      ],
    });
    return {
      mutation: prepared.mutation,
      unexpected: path.join(source, "unexpected.bin"),
      target: path.join(storageRoot(), ...targetKey.split("/")),
    };
  };

  it("refuses a trash whose tree gained a file before it started, and leaves the folder usable", async () => {
    const { mutation, unexpected, target } = await prepareTrashOfChangedTree();

    await expect(execute(mutation)).rejects.toMatchObject({
      code: "STORAGE_ITEM_CHANGED",
      status: 409,
    });
    await expect(readFile(unexpected, "utf8")).resolves.toBe("private");
    await expect(access(target)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(
      db
        .selectFrom("StorageMutation")
        .select(["status", "recoveryRequiredAt"])
        .where("id", "=", mutation.id)
        .executeTakeFirstOrThrow(),
    ).resolves.toEqual({ status: "aborted", recoveryRequiredAt: null });
    expect(
      await countRows(
        db
          .selectFrom("StorageMutationResource")
          .where("mutationId", "=", mutation.id)
          .where("releasedAt", "is", null),
      ),
    ).toBe(0);
  });

  it("still fails closed when a changed tree is found after an interrupted attempt", async () => {
    const { mutation, unexpected } = await prepareTrashOfChangedTree();
    // An earlier attempt may have moved something, so the mismatch is real doubt.
    await db
      .updateTable("StorageMutation")
      .set({ attemptCount: 1 })
      .where("id", "=", mutation.id)
      .returning("id")
      .executeTakeFirstOrThrow();

    await expect(execute(mutation)).rejects.toBeInstanceOf(
      StorageMutationAmbiguityError,
    );
    await expect(readFile(unexpected, "utf8")).resolves.toBe("private");
    await expect(
      db
        .selectFrom("StorageMutation")
        .select("status")
        .where("id", "=", mutation.id)
        .executeTakeFirstOrThrow(),
    ).resolves.toEqual({ status: "recovery_required" });
  });

  it("moves a file back when the last attempt fails after the rename but before it is recorded", async () => {
    const user = await createUser();
    const sourceKey = `files/${user.storageId}/unrecorded.bin`;
    const targetKey = `files/${user.storageId}/moved/unrecorded.bin`;
    const source = path.join(storageRoot(), ...sourceKey.split("/"));
    const target = path.join(storageRoot(), ...targetKey.split("/"));
    const bytes = Buffer.from("unrecorded move");
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(source, bytes);
    const prepared = await prepareStorageMutation({
      kind: "file_move",
      ownerUserId: user.id,
      idempotencyKey: randomUUID(),
      requestHash: randomUUID(),
      intentJson: intent([]) as unknown as JsonValue,
      steps: [
        {
          action: "rename",
          sourceKey,
          targetKey,
          expectedNodeType: "file",
          expectedSizeBytes: BigInt(bytes.length),
          expectedChecksum: createHash("sha256").update(bytes).digest("hex"),
        },
      ],
    });
    await db
      .updateTable("StorageMutation")
      .set({ attemptCount: STORAGE_MUTATION_MAX_PRECOMMIT_ATTEMPTS - 1 })
      .where("id", "=", prepared.mutation.id)
      .returning("id")
      .executeTakeFirstOrThrow();

    await expect(
      claimAndExecuteStorageMutation({
        mutationId: prepared.mutation.id,
        filesRoot: storageRoot(),
        leaseOwner: `test:${randomUUID()}`,
        commitMetadata: (tx) =>
          applyStorageMutationIntentMetadata(tx, prepared.mutation.intentJson),
        executionHook: async (boundary) => {
          if (boundary === "filesystem_step_applied") {
            throw new Error("The step could not be recorded.");
          }
        },
      }),
    ).rejects.toMatchObject({ code: "STORAGE_MUTATION_ABORTED" });
    await expect(readFile(source)).resolves.toEqual(bytes);
    await expect(access(target)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(
      db
        .selectFrom("StorageMutation")
        .select("status")
        .where("id", "=", prepared.mutation.id)
        .executeTakeFirstOrThrow(),
    ).resolves.toEqual({ status: "aborted" });
  });

  it("preserves bytes added after trash when purge validates the stored manifest", async () => {
    const user = await createUser();
    const trashKey = `.trash/${user.storageId}/folders/retained`;
    const quarantineKey = `tmp/quarantine/${randomUUID()}/tree`;
    const trashPath = path.join(storageRoot(), ...trashKey.split("/"));
    await mkdir(trashPath, { recursive: true });
    const knownBytes = Buffer.from("known");
    await writeFile(path.join(trashPath, "known.bin"), knownBytes);
    const capturedDigest = calculateCapturedTreeManifestDigest([
      {
        kind: "file",
        relativeKey: "known.bin",
        sizeBytes: BigInt(knownBytes.length),
        checksum: createHash("sha256").update(knownBytes).digest("hex"),
      },
    ]);
    await writeFile(path.join(trashPath, "added-later.bin"), "private");
    const prepared = await prepareStorageMutation({
      kind: "folder_purge",
      ownerUserId: user.id,
      idempotencyKey: randomUUID(),
      requestHash: randomUUID(),
      intentJson: intent([]) as unknown as JsonValue,
      steps: [
        {
          action: "rename",
          sourceKey: trashKey,
          targetKey: quarantineKey,
          expectedNodeType: "directory",
          treeManifestDigest: capturedDigest,
        },
        {
          action: "delete_tree",
          targetKey: quarantineKey,
          expectedNodeType: "directory",
          treeManifestDigest: capturedDigest,
        },
      ],
    });

    await expect(execute(prepared.mutation)).rejects.toBeInstanceOf(
      StorageMutationAmbiguityError,
    );
    await expect(
      (await import("node:fs/promises")).readFile(
        path.join(trashPath, "added-later.bin"),
        "utf8",
      ),
    ).resolves.toBe("private");
  });

  it("finishes an account delete that stopped halfway through a folder", async () => {
    const user = await createUser();
    const rootKey = `files/${user.storageId}`;
    const quarantineKey = `tmp/quarantine/${randomUUID()}/${rootKey}`;
    const rootPath = path.join(storageRoot(), ...rootKey.split("/"));
    const quarantinePath = path.join(
      storageRoot(),
      ...quarantineKey.split("/"),
    );
    await mkdir(rootPath, { recursive: true });
    const files = ["a.bin", "b.bin"].map((name) => {
      const bytes = Buffer.from(name);
      return {
        kind: "file" as const,
        relativeKey: name,
        sizeBytes: BigInt(bytes.length),
        checksum: createHash("sha256").update(bytes).digest("hex"),
        bytes,
      };
    });
    for (const file of files) {
      await writeFile(path.join(rootPath, file.relativeKey), file.bytes);
    }
    const treeManifestDigest = calculateCapturedTreeManifestDigest(
      files.map(({ bytes: _bytes, ...entry }) => entry),
    );
    const prepared = await prepareStorageMutation({
      kind: "account_delete",
      ownerUserId: user.id,
      idempotencyKey: randomUUID(),
      requestHash: randomUUID(),
      intentJson: intent([]) as unknown as JsonValue,
      steps: [
        {
          action: "rename",
          sourceKey: rootKey,
          targetKey: quarantineKey,
          expectedNodeType: "directory",
          treeManifestDigest,
        },
        {
          action: "delete_tree",
          targetKey: quarantineKey,
          expectedNodeType: "directory",
          treeManifestDigest,
        },
      ],
    });
    await expect(
      claimAndExecuteStorageMutation({
        mutationId: prepared.mutation.id,
        filesRoot: storageRoot(),
        leaseOwner: `test:${randomUUID()}`,
        commitMetadata: async () => null,
        // Cleanup runs after the change is committed and the rename recorded.
        executionHook: async (boundary) => {
          if (boundary === "finalization_started") {
            throw new StorageMutationAbruptInterruptionError(boundary);
          }
        },
      }),
    ).rejects.toBeInstanceOf(StorageMutationAbruptInterruptionError);
    // The process died partway through removing the quarantined folder.
    await rm(path.join(quarantinePath, "a.bin"));

    await forceMutationRecoveryNow(prepared.mutation.id);
    await recoverStorageMutations({
      storagePaths: storagePaths(),
      leaseOwner: `recovery:${randomUUID()}`,
    });

    await expect(
      db
        .selectFrom("StorageMutation")
        .select("status")
        .where("id", "=", prepared.mutation.id)
        .executeTakeFirstOrThrow(),
    ).resolves.toEqual({ status: "succeeded" });
    await expect(access(quarantinePath)).rejects.toMatchObject({
      code: "ENOENT",
    });
    await expect(access(rootPath)).rejects.toMatchObject({ code: "ENOENT" });
  });

  describe("a file checksum read once", () => {
    const bytes = Buffer.from("staged");
    // Change times cannot be set back, so a settled file has to wait it out.
    const seedSettledFile = async (storageKey: string) => {
      await mkdir(path.dirname(storagePath(storageKey)), { recursive: true });
      await writeFile(storagePath(storageKey), bytes);
      await new Promise((resolve) => setTimeout(resolve, 2_100));
      return storagePath(storageKey);
    };
    const prepareFileRename = (
      ownerUserId: string,
      sourceKey: string,
      expectedChecksum: string,
      expectedFileStat: string | null,
    ) =>
      prepareStorageMutation({
        kind: "upload_create",
        ownerUserId,
        idempotencyKey: randomUUID(),
        requestHash: randomUUID(),
        intentJson: intent([]) as unknown as JsonValue,
        steps: [
          {
            action: "rename",
            sourceKey,
            targetKey: `${sourceKey}-moved`,
            expectedNodeType: "file",
            expectedSizeBytes: BigInt(bytes.length),
            expectedChecksum,
            expectedFileStat,
          },
        ],
      });
    // A checksum the bytes do not have: only a check that reads them refuses it.
    const wrongChecksum = "0".repeat(64);

    it("gives no fingerprint for a file written moments ago", async () => {
      const user = await createUser();
      const key = `tmp/uploads/${user.id}-fresh.part`;
      await mkdir(path.dirname(storagePath(key)), { recursive: true });
      await writeFile(storagePath(key), bytes);

      await expect(hashFileWithStat(storagePath(key))).resolves.toEqual({
        checksum: checksumOf(bytes),
        fileStat: null,
      });
    });

    it(
      "moves a file checked a moment ago without reading it again",
      { timeout: 15_000 },
      async () => {
        const user = await createUser();
        const trusted = `tmp/uploads/${user.id}-trusted.part`;
        const read = await hashFileWithStat(await seedSettledFile(trusted));
        expect(read.checksum).toBe(checksumOf(bytes));
        expect(read.fileStat).not.toBeNull();

        const moved = await prepareFileRename(
          user.id,
          trusted,
          wrongChecksum,
          read.fileStat,
        );
        await execute(moved.mutation);
        await expectStorageBytes(`${trusted}-moved`, bytes);

        const unfingerprinted = `tmp/uploads/${user.id}-plain.part`;
        await seedSettledFile(unfingerprinted);
        const refused = await prepareFileRename(
          user.id,
          unfingerprinted,
          wrongChecksum,
          null,
        );
        await expect(execute(refused.mutation)).rejects.toMatchObject({
          code: "STORAGE_ITEM_CHANGED",
        });
        await expectStorageBytes(unfingerprinted, bytes);
      },
    );

    it(
      "reads a file again when it was written after its check",
      { timeout: 15_000 },
      async () => {
        const user = await createUser();
        const key = `tmp/uploads/${user.id}-edited.part`;
        const read = await hashFileWithStat(await seedSettledFile(key));
        // Same size, different bytes: only the change time gives it away.
        await writeFile(storagePath(key), "STAGED");

        const refused = await prepareFileRename(
          user.id,
          key,
          read.checksum,
          read.fileStat,
        );
        await expect(execute(refused.mutation)).rejects.toMatchObject({
          code: "STORAGE_ITEM_CHANGED",
        });
        await expectStorageBytes(key, Buffer.from("STAGED"));
      },
    );

    it(
      "reads every byte again on a retried attempt",
      { timeout: 15_000 },
      async () => {
        const user = await createUser();
        const key = `tmp/uploads/${user.id}-retried.part`;
        const read = await hashFileWithStat(await seedSettledFile(key));
        const prepared = await prepareFileRename(
          user.id,
          key,
          wrongChecksum,
          read.fileStat,
        );
        await db
          .updateTable("StorageMutation")
          .set({ attemptCount: 1 })
          .where("id", "=", prepared.mutation.id)
          .returning("id")
          .executeTakeFirstOrThrow();

        await expect(execute(prepared.mutation)).rejects.toBeInstanceOf(
          StorageMutationAmbiguityError,
        );
        await expectStorageBytes(key, bytes);
      },
    );
  });

  describe("tree manifests with an lstat fingerprint", () => {
    const knownBytes = Buffer.from("known");
    const knownEntry = {
      kind: "file" as const,
      relativeKey: "known.bin",
      sizeBytes: BigInt(knownBytes.length),
      checksum: createHash("sha256").update(knownBytes).digest("hex"),
    };
    const known = async () => [knownEntry];
    const seedTree = async (storageKey: string, { settled = true } = {}) => {
      const treePath = path.join(storageRoot(), ...storageKey.split("/"));
      await mkdir(treePath, { recursive: true });
      const filePath = path.join(treePath, "known.bin");
      await writeFile(filePath, knownBytes);
      if (settled) {
        const anHourAgo = new Date(Date.now() - 60 * 60 * 1000);
        await utimes(filePath, anHourAgo, anHourAgo);
      }
      return treePath;
    };
    const prepareTreeRename = async (
      ownerUserId: string,
      sourceKey: string,
      targetKey: string,
      treeManifestDigest: string,
    ) =>
      prepareStorageMutation({
        kind: "folder_rename",
        ownerUserId,
        idempotencyKey: randomUUID(),
        requestHash: randomUUID(),
        intentJson: intent([]) as unknown as JsonValue,
        steps: [
          {
            action: "rename",
            sourceKey,
            targetKey,
            expectedNodeType: "directory",
            treeManifestDigest,
          },
        ],
      });
    const statusOf = (id: string) =>
      db
        .selectFrom("StorageMutation")
        .select("status")
        .where("id", "=", id)
        .executeTakeFirstOrThrow();

    it("captures only the content digest when the disk differs from metadata", async () => {
      const user = await createUser();
      const treePath = await seedTree(`files/${user.storageId}/differs`);
      await writeFile(path.join(treePath, "unexpected.bin"), "private");

      await expect(captureTreeManifest(treePath, known)).resolves.toBe(
        calculateCapturedTreeManifestDigest([knownEntry]),
      );
      await expect(
        captureTreeManifest(`${treePath}-missing`, known),
      ).resolves.toBe(calculateCapturedTreeManifestDigest([knownEntry]));
    });

    it("captures only the content digest for a file written moments ago", async () => {
      const user = await createUser();
      // A same-size write in the same clock tick would keep every lstat field.
      const treePath = await seedTree(`files/${user.storageId}/fresh`, {
        settled: false,
      });

      await expect(captureTreeManifest(treePath, known)).resolves.toBe(
        calculateCapturedTreeManifestDigest([knownEntry]),
      );
    });

    it("captures only the content digest when a file changes while its checksum is read", async () => {
      const user = await createUser();
      const treePath = await seedTree(`files/${user.storageId}/racing`);

      await expect(
        captureTreeManifest(treePath, async () => {
          // Same size, written after the first stat and before the second.
          await writeFile(path.join(treePath, "known.bin"), "KNOWN");
          return [knownEntry];
        }),
      ).resolves.toBe(calculateCapturedTreeManifestDigest([knownEntry]));
    });

    it("moves an unchanged tree and refuses one edited in place", async () => {
      const user = await createUser();
      const unchangedKey = `files/${user.storageId}/unchanged`;
      const editedKey = `files/${user.storageId}/edited`;
      const unchanged = await seedTree(unchangedKey);
      const edited = await seedTree(editedKey);
      const unchangedDigest = await captureTreeManifest(unchanged, known);
      const editedDigest = await captureTreeManifest(edited, known);
      expect(unchangedDigest).toMatch(/^v3:/);
      // Same size, different bytes: only the change time gives it away.
      await writeFile(path.join(edited, "known.bin"), "KNOWN");

      const moved = await prepareTreeRename(
        user.id,
        unchangedKey,
        `${unchangedKey}-moved`,
        unchangedDigest,
      );
      await execute(moved.mutation);
      await expect(statusOf(moved.mutation.id)).resolves.toEqual({
        status: "succeeded",
      });

      const refused = await prepareTreeRename(
        user.id,
        editedKey,
        `${editedKey}-moved`,
        editedDigest,
      );
      await expect(execute(refused.mutation)).rejects.toMatchObject({
        code: "STORAGE_ITEM_CHANGED",
      });
      await expect(
        readFile(path.join(edited, "known.bin"), "utf8"),
      ).resolves.toBe("KNOWN");
      await expect(statusOf(refused.mutation.id)).resolves.toEqual({
        status: "aborted",
      });
    });

    it("reads every byte again on a retried attempt", async () => {
      const user = await createUser();
      const sourceKey = `files/${user.storageId}/retried`;
      await seedTree(sourceKey);
      const captured = await captureTreeManifest(
        path.join(storageRoot(), ...sourceKey.split("/")),
        known,
      );
      // Matching stats with a content digest the bytes do not have: only a
      // check that reads the bytes can refuse it.
      const [, , statHash] = captured.split(":");
      const prepared = await prepareTreeRename(
        user.id,
        sourceKey,
        `${sourceKey}-moved`,
        `v3:${"0".repeat(64)}:${statHash}`,
      );
      await db
        .updateTable("StorageMutation")
        .set({ attemptCount: 1 })
        .where("id", "=", prepared.mutation.id)
        .returning("id")
        .executeTakeFirstOrThrow();

      await expect(execute(prepared.mutation)).rejects.toBeInstanceOf(
        StorageMutationAmbiguityError,
      );
      await expect(
        readFile(
          path.join(storageRoot(), ...sourceKey.split("/"), "known.bin"),
          "utf8",
        ),
      ).resolves.toBe("known");
    });

    it("keeps bytes added to a trash tree after its fingerprint was stored", async () => {
      const user = await createUser();
      const trashKey = `.trash/${user.storageId}/folders/fingerprinted`;
      const quarantineKey = `tmp/quarantine/${randomUUID()}/tree`;
      const trashPath = await seedTree(trashKey);
      const storedDigest = await captureTreeManifest(trashPath, known);
      expect(storedDigest).toMatch(/^v3:/);
      await writeFile(path.join(trashPath, "added-later.bin"), "private");
      const prepared = await prepareStorageMutation({
        kind: "folder_purge",
        ownerUserId: user.id,
        idempotencyKey: randomUUID(),
        requestHash: randomUUID(),
        intentJson: intent([]) as unknown as JsonValue,
        steps: [
          {
            action: "rename",
            sourceKey: trashKey,
            targetKey: quarantineKey,
            expectedNodeType: "directory",
            treeManifestDigest: storedDigest,
          },
          {
            action: "delete_tree",
            targetKey: quarantineKey,
            expectedNodeType: "directory",
            treeManifestDigest: storedDigest,
          },
        ],
      });

      await expect(execute(prepared.mutation)).rejects.toBeInstanceOf(
        StorageMutationAmbiguityError,
      );
      await expect(
        readFile(path.join(trashPath, "added-later.bin"), "utf8"),
      ).resolves.toBe("private");
    });
  });

  it("rolls forward after rename completed but step-state write was lost", async () => {
    const user = await createUser();
    const sourceKey = `files/${user.storageId}/source.bin`;
    const targetKey = `files/${user.storageId}/target.bin`;
    const source = path.join(storageRoot(), ...sourceKey.split("/"));
    const target = path.join(storageRoot(), ...targetKey.split("/"));
    await mkdir(path.dirname(source), { recursive: true });
    await writeFile(source, "restart-safe");
    const checksum = createHash("sha256").update("restart-safe").digest("hex");
    const prepared = await prepareStorageMutation({
      kind: "file_rename",
      ownerUserId: user.id,
      idempotencyKey: randomUUID(),
      requestHash: randomUUID(),
      intentJson: intent([]) as unknown as JsonValue,
      steps: [
        {
          action: "rename",
          sourceKey,
          targetKey,
          expectedNodeType: "file",
          expectedSizeBytes: 12n,
          expectedChecksum: checksum,
        },
      ],
    });
    await rename(source, target);

    await execute(prepared.mutation);

    await expect(
      db
        .selectFrom("StorageMutation")
        .selectAll()
        .where("id", "=", prepared.mutation.id)
        .executeTakeFirstOrThrow(),
    ).resolves.toMatchObject({ status: "succeeded" });
  });

  it.each([false, true])(
    "renames to a new letter case (already renamed before restart: %s)",
    async (renamedBeforeRestart) => {
      const user = await createUser();
      const sourceKey = `files/${user.storageId}/case/photo.jpg`;
      const targetKey = `files/${user.storageId}/case/Photo.jpg`;
      const source = path.join(storageRoot(), ...sourceKey.split("/"));
      const target = path.join(storageRoot(), ...targetKey.split("/"));
      await mkdir(path.dirname(source), { recursive: true });
      await writeFile(source, "case-only");
      const prepared = await prepareStorageMutation({
        kind: "file_rename",
        ownerUserId: user.id,
        idempotencyKey: randomUUID(),
        requestHash: randomUUID(),
        intentJson: intent([]) as unknown as JsonValue,
        steps: [
          {
            action: "rename",
            sourceKey,
            targetKey,
            expectedNodeType: "file",
            expectedSizeBytes: 9n,
            expectedChecksum: createHash("sha256")
              .update("case-only")
              .digest("hex"),
          },
        ],
      });
      if (renamedBeforeRestart) await rename(source, target);

      await execute(prepared.mutation);

      await expect(readdir(path.dirname(target))).resolves.toEqual([
        "Photo.jpg",
      ]);
      await expect(readFile(target, "utf8")).resolves.toBe("case-only");
      await expect(
        db
          .selectFrom("StorageMutation")
          .selectAll()
          .where("id", "=", prepared.mutation.id)
          .executeTakeFirstOrThrow(),
      ).resolves.toMatchObject({ status: "succeeded" });
    },
  );

  it.each(executorBoundaryCases)(
    "recovers $family after interruption at $boundary ($phase)",
    async ({ family, boundary, phase }) => {
      const caseId = randomUUID();
      const fixture = await prepareBoundaryFixture(family);
      let interrupted = false;

      await expect(
        claimAndExecuteStorageMutation({
          mutationId: fixture.mutation.id,
          filesRoot: storageRoot(),
          leaseOwner: `boundary:${caseId}`,
          commitMetadata: (tx) =>
            applyStorageMutationIntentMetadata(tx, fixture.mutation.intentJson),
          executionHook: async (reached, step) => {
            const reachedPhase =
              step?.action === "rename"
                ? "forward"
                : step?.action === "delete_file"
                  ? "cleanup"
                  : null;
            if (
              !interrupted &&
              reached === boundary &&
              (phase === null || phase === reachedPhase)
            ) {
              interrupted = true;
              throw new StorageMutationAbruptInterruptionError(boundary);
            }
          },
        }),
      ).rejects.toThrow(`Abrupt interruption at ${boundary}.`);
      expect(interrupted).toBe(true);

      const interruptedMutation = await db
        .selectFrom("StorageMutation")
        .select([
          "status",
          "leaseOwner",
          "metadataCommittedAt",
          "completedAt",
          "recoveryRequiredAt",
          "nextAttemptAt",
        ])
        .where("id", "=", fixture.mutation.id)
        .executeTakeFirstOrThrow();
      if (boundary === "completed") {
        expect(interruptedMutation).toMatchObject({
          status: "succeeded",
          leaseOwner: null,
          metadataCommittedAt: expect.any(Date),
          completedAt: expect.any(Date),
          recoveryRequiredAt: null,
          nextAttemptAt: null,
        });
      } else if (boundary === "metadata_committed") {
        expect(interruptedMutation).toMatchObject({
          status: "metadata_committed",
          leaseOwner: `boundary:${caseId}`,
          metadataCommittedAt: expect.any(Date),
          completedAt: null,
          recoveryRequiredAt: null,
          nextAttemptAt: null,
        });
      } else if (
        boundary === "finalization_started" ||
        phase === "cleanup" ||
        boundary === "cleanup_steps_applied"
      ) {
        expect(interruptedMutation).toMatchObject({
          status: "finalizing",
          leaseOwner: `boundary:${caseId}`,
          metadataCommittedAt: expect.any(Date),
          completedAt: null,
          recoveryRequiredAt: null,
          nextAttemptAt: null,
        });
      } else {
        expect(interruptedMutation).toMatchObject({
          status: "running",
          leaseOwner: `boundary:${caseId}`,
          metadataCommittedAt: null,
          completedAt: null,
          recoveryRequiredAt: null,
          nextAttemptAt: null,
        });
      }
      await fixture.assertInterrupted();

      if (boundary !== "completed") {
        await forceMutationRecoveryNow(fixture.mutation.id);
        await recoverStorageMutations({
          storagePaths: storagePaths(),
          leaseOwner: `recovery:${caseId}`,
        });
      }

      await expect(
        db
          .selectFrom("StorageMutation")
          .select(["status", "recoveryRequiredAt"])
          .where("id", "=", fixture.mutation.id)
          .executeTakeFirstOrThrow(),
      ).resolves.toEqual({
        status: "succeeded",
        recoveryRequiredAt: null,
      });
      await expect(
        db
          .selectFrom("StorageMutationStep")
          .select("status")
          .where("mutationId", "=", fixture.mutation.id)
          .orderBy("ordinal")
          .execute(),
      ).resolves.toEqual(
        fixture.mutation.steps.map(() => ({ status: "applied" })),
      );
      await expect(
        db
          .selectFrom("StorageMutationResource")
          .selectAll()
          .where("mutationId", "=", fixture.mutation.id)
          .where("releasedAt", "is", null)
          .execute(),
      ).resolves.toEqual([]);
      await fixture.assertRecovered();
    },
  );

  it("recovers after an interrupted rename", async () => {
    const user = await createUser();
    const sourceKey = `files/${user.storageId}/executor-source.bin`;
    const targetKey = `files/${user.storageId}/executor-target.bin`;
    const source = path.join(storageRoot(), ...sourceKey.split("/"));
    const target = path.join(storageRoot(), ...targetKey.split("/"));
    const bytes = Buffer.from("executor-boundary");
    await mkdir(path.dirname(source), { recursive: true });
    await writeFile(source, bytes);
    const prepared = await prepareStorageMutation({
      kind: "file_move",
      ownerUserId: user.id,
      idempotencyKey: randomUUID(),
      requestHash: randomUUID(),
      intentJson: intent([]) as unknown as JsonValue,
      steps: [
        {
          action: "rename",
          sourceKey,
          targetKey,
          expectedNodeType: "file",
          expectedSizeBytes: BigInt(bytes.length),
          expectedChecksum: createHash("sha256").update(bytes).digest("hex"),
        },
      ],
    });
    const claimed = await claimStorageMutation({
      id: prepared.mutation.id,
      leaseOwner: "faulted-executor",
    });

    await expect(
      applyStorageMutationSteps({
        mutation: claimed!,
        filesRoot: storageRoot(),
        leaseOwner: "faulted-executor",
        leaseToken: claimed!.leaseToken,
        phase: "forward",
        afterFilesystemStep: async () => {
          throw new Error("simulated process termination");
        },
      }),
    ).rejects.toThrow("simulated process termination");
    await expect(
      db
        .selectFrom("StorageMutationStep")
        .select("status")
        .where("id", "=", prepared.mutation.steps[0]!.id)
        .executeTakeFirstOrThrow(),
    ).resolves.toEqual({ status: "pending" });
    await expect(
      (await import("node:fs/promises")).access(target),
    ).resolves.toBe(undefined);
    await db
      .updateTable("StorageMutation")
      .set({ leaseExpiresAt: new Date(0) })
      .where("id", "=", prepared.mutation.id)
      .returning("id")
      .executeTakeFirstOrThrow();

    await execute(prepared.mutation);
    await expect(
      db
        .selectFrom("StorageMutation")
        .select("status")
        .where("id", "=", prepared.mutation.id)
        .executeTakeFirstOrThrow(),
    ).resolves.toEqual({ status: "succeeded" });
  });

  it("recovers after child-process death following rename", async () => {
    const user = await createUser();
    const sourceKey = `files/${user.storageId}/child-source.bin`;
    const targetKey = `files/${user.storageId}/child-target.bin`;
    const source = path.join(storageRoot(), ...sourceKey.split("/"));
    const target = path.join(storageRoot(), ...targetKey.split("/"));
    await mkdir(path.dirname(source), { recursive: true });
    await writeFile(source, "killed-after-rename");
    const checksum = createHash("sha256")
      .update("killed-after-rename")
      .digest("hex");
    const prepared = await prepareStorageMutation({
      kind: "file_rename",
      ownerUserId: user.id,
      idempotencyKey: randomUUID(),
      requestHash: randomUUID(),
      intentJson: intent([]) as unknown as JsonValue,
      steps: [
        {
          action: "rename",
          sourceKey,
          targetKey,
          expectedNodeType: "file",
          expectedSizeBytes: 19n,
          expectedChecksum: checksum,
        },
      ],
    });
    const childScript = `
      import { claimAndExecuteStorageMutation } from "@staaash/db/storage-mutation-executor";
      const [mutationId, filesRoot] = process.argv.slice(1);
      await claimAndExecuteStorageMutation({
        mutationId,
        filesRoot,
        leaseOwner: \`kill-fixture:\${process.pid}\`,
        commitMetadata: async () => null,
        executionHook: async (boundary) => {
          if (boundary === "filesystem_step_applied") {
            process.kill(process.pid, "SIGKILL");
          }
        },
      });
    `;
    const child = spawn(
      process.execPath,
      [
        "--input-type=module",
        "--eval",
        childScript,
        prepared.mutation.id,
        storageRoot(),
      ],
      {
        env: process.env,
        stdio: "ignore",
      },
    );
    const [exitCode, exitSignal] = (await once(child, "exit")) as [
      number | null,
      NodeJS.Signals | null,
    ];
    if (process.platform === "win32") {
      expect(
        exitSignal === "SIGKILL" ||
          (typeof exitCode === "number" && exitCode !== 0),
      ).toBe(true);
    } else {
      expect(exitCode).toBeNull();
      expect(exitSignal).toBe("SIGKILL");
    }

    await expect(
      db
        .selectFrom("StorageMutationStep")
        .select("status")
        .where("id", "=", prepared.mutation.steps[0]!.id)
        .executeTakeFirstOrThrow(),
    ).resolves.toEqual({ status: "pending" });
    await expectStorageMissing(sourceKey);
    await expectStorageBytes(targetKey, Buffer.from("killed-after-rename"));
    const killedMutation = await db
      .selectFrom("StorageMutation")
      .select(["status", "leaseOwner", "metadataCommittedAt", "completedAt"])
      .where("id", "=", prepared.mutation.id)
      .executeTakeFirstOrThrow();
    expect(killedMutation.status).toBe("running");
    expect(killedMutation.leaseOwner).toMatch(/^kill-fixture:\d+$/);
    expect(killedMutation.metadataCommittedAt).toBeNull();
    expect(killedMutation.completedAt).toBeNull();
    await forceMutationRecoveryNow(prepared.mutation.id);
    await recoverStorageMutations({
      storagePaths: storagePaths(),
      leaseOwner: "child-kill-recovery",
    });
    await expect(
      db
        .selectFrom("StorageMutation")
        .selectAll()
        .where("id", "=", prepared.mutation.id)
        .executeTakeFirstOrThrow(),
    ).resolves.toMatchObject({ status: "succeeded" });
  });

  describe("an upload group", () => {
    const FILES = 12;
    const bytesOf = (index: number) => Buffer.from(`group file ${index}`);
    const checksumOf = (bytes: Buffer) =>
      createHash("sha256").update(bytes).digest("hex");
    const stageGroup = async (storageId: string) => {
      const group = Array.from({ length: FILES }, (_, index) => ({
        sourceKey: `tmp/uploads/${randomUUID()}`,
        targetKey: `files/${storageId}/group/${index}.bin`,
        bytes: bytesOf(index),
      }));
      await mkdir(path.join(storageRoot(), "tmp", "uploads"), {
        recursive: true,
      });
      await mkdir(path.join(storageRoot(), "files", storageId, "group"), {
        recursive: true,
      });
      for (const { sourceKey, bytes } of group) {
        await writeFile(
          path.join(storageRoot(), ...sourceKey.split("/")),
          bytes,
        );
      }
      return group;
    };
    const prepareGroup = (
      ownerUserId: string,
      group: Awaited<ReturnType<typeof stageGroup>>,
    ) =>
      prepareStorageMutation({
        kind: "upload_create",
        ownerUserId,
        idempotencyKey: randomUUID(),
        requestHash: randomUUID(),
        intentJson: intent([]) as unknown as JsonValue,
        steps: group.map(({ sourceKey, targetKey, bytes }) => ({
          action: "rename" as const,
          sourceKey,
          targetKey,
          expectedNodeType: "file" as const,
          expectedSizeBytes: BigInt(bytes.length),
          expectedChecksum: checksumOf(bytes),
        })),
      });
    const stepStatuses = async (mutationId: string) =>
      (
        await db
          .selectFrom("StorageMutationStep")
          .select("status")
          .where("mutationId", "=", mutationId)
          .execute()
      ).map(({ status }) => status);

    it("saves every file after the process dies between its moves and their record", async () => {
      const user = await createUser();
      const group = await stageGroup(user.storageId);
      const prepared = await prepareGroup(user.id, group);
      const child = spawn(
        process.execPath,
        [
          "--input-type=module",
          "--eval",
          `
            import { claimAndExecuteStorageMutation } from "@staaash/db/storage-mutation-executor";
            const [mutationId, filesRoot] = process.argv.slice(1);
            await claimAndExecuteStorageMutation({
              mutationId,
              filesRoot,
              leaseOwner: \`kill-fixture:\${process.pid}\`,
              commitMetadata: async () => null,
              executionHook: async (boundary) => {
                if (boundary === "filesystem_step_applied") {
                  process.kill(process.pid, "SIGKILL");
                }
              },
            });
          `,
          prepared.mutation.id,
          storageRoot(),
        ],
        { env: process.env, stdio: "ignore" },
      );
      await once(child, "exit");

      // Moves landed on disk, but the journal recorded none of them.
      await expectStorageBytes(group[0]!.targetKey, group[0]!.bytes);
      expect(await stepStatuses(prepared.mutation.id)).not.toContain("applied");

      await forceMutationRecoveryNow(prepared.mutation.id);
      await recoverStorageMutations({
        storagePaths: storagePaths(),
        leaseOwner: "group-kill-recovery",
      });

      await expect(
        db
          .selectFrom("StorageMutation")
          .select("status")
          .where("id", "=", prepared.mutation.id)
          .executeTakeFirstOrThrow(),
      ).resolves.toEqual({ status: "succeeded" });
      for (const { sourceKey, targetKey, bytes } of group) {
        await expectStorageMissing(sourceKey);
        await expectStorageBytes(targetKey, bytes);
      }
    });

    it("moves every file back when its last attempt fails before the record", async () => {
      const user = await createUser();
      const group = await stageGroup(user.storageId);
      const prepared = await prepareGroup(user.id, group);
      await db
        .updateTable("StorageMutation")
        .set({ attemptCount: STORAGE_MUTATION_MAX_PRECOMMIT_ATTEMPTS - 1 })
        .where("id", "=", prepared.mutation.id)
        .returning("id")
        .executeTakeFirstOrThrow();

      await expect(
        claimAndExecuteStorageMutation({
          mutationId: prepared.mutation.id,
          filesRoot: storageRoot(),
          leaseOwner: `test:${randomUUID()}`,
          commitMetadata: async () => null,
          executionHook: async (boundary) => {
            if (boundary === "filesystem_step_applied") {
              throw new Error("The step could not be recorded.");
            }
          },
        }),
      ).rejects.toMatchObject({ code: "STORAGE_MUTATION_ABORTED" });

      for (const { sourceKey, targetKey, bytes } of group) {
        await expectStorageBytes(sourceKey, bytes);
        await expectStorageMissing(targetKey);
      }
    });

    it("keeps the files that moved and stops when one staged file is wrong", async () => {
      const user = await createUser();
      const group = await stageGroup(user.storageId);
      const broken = group[3]!;
      await writeFile(
        path.join(storageRoot(), ...broken.sourceKey.split("/")),
        "changed after staging",
      );
      const prepared = await prepareGroup(user.id, group);

      await expect(execute(prepared.mutation)).rejects.toBeDefined();

      await expectStorageBytes(
        broken.sourceKey,
        Buffer.from("changed after staging"),
      );
      await expectStorageMissing(broken.targetKey);
      const steps = await db
        .selectFrom("StorageMutationStep")
        .select(["targetKey", "status", "lastError"])
        .where("mutationId", "=", prepared.mutation.id)
        .execute();
      for (const { targetKey, status, lastError } of steps) {
        const file = group.find((entry) => entry.targetKey === targetKey)!;
        if (status === "applied") {
          await expectStorageBytes(file.targetKey, file.bytes);
        } else if (file === broken) {
          expect(lastError).not.toBeNull();
        } else {
          await expectStorageBytes(file.sourceKey, file.bytes);
        }
      }
      expect(steps.filter(({ status }) => status === "applied")).not.toEqual(
        [],
      );
    });
  });

  it("preserves a preexisting wrong target when the rename source is missing", async () => {
    const user = await createUser();
    const sourceKey = `files/${user.storageId}/missing.bin`;
    const targetKey = `files/${user.storageId}/collision.bin`;
    const target = path.join(storageRoot(), ...targetKey.split("/"));
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, "unrelated-private-bytes");
    const prepared = await prepareStorageMutation({
      kind: "file_rename",
      ownerUserId: user.id,
      idempotencyKey: randomUUID(),
      requestHash: randomUUID(),
      intentJson: intent([]) as unknown as JsonValue,
      steps: [
        {
          action: "rename",
          sourceKey,
          targetKey,
          expectedNodeType: "file",
          expectedSizeBytes: 8n,
          expectedChecksum: createHash("sha256")
            .update("expected")
            .digest("hex"),
        },
      ],
    });

    await expect(execute(prepared.mutation)).rejects.toBeInstanceOf(
      StorageMutationAmbiguityError,
    );
    await expect(
      (await import("node:fs/promises")).readFile(target, "utf8"),
    ).resolves.toBe("unrelated-private-bytes");
    await expect(
      db
        .selectFrom("StorageMutation")
        .selectAll()
        .where("id", "=", prepared.mutation.id)
        .executeTakeFirstOrThrow(),
    ).resolves.toMatchObject({ status: "recovery_required" });
  });

  it.each([
    { name: "both source and target exist", source: "file", target: "file" },
    { name: "both source and target are absent", source: null, target: null },
    {
      name: "the inferred target has the wrong node type",
      source: null,
      target: "directory",
    },
  ] as const)("fails closed when $name", async ({ source, target }) => {
    const user = await createUser();
    const sourceKey = `files/${user.storageId}/matrix-source.bin`;
    const targetKey = `files/${user.storageId}/matrix-target.bin`;
    const sourcePath = path.join(storageRoot(), ...sourceKey.split("/"));
    const targetPath = path.join(storageRoot(), ...targetKey.split("/"));
    const bytes = Buffer.from("matrix-bytes");
    await mkdir(path.dirname(sourcePath), { recursive: true });
    if (source === "file") await writeFile(sourcePath, bytes);
    if (target === "file") await writeFile(targetPath, bytes);
    if (target === "directory") await mkdir(targetPath);
    const prepared = await prepareStorageMutation({
      kind: "file_restore",
      ownerUserId: user.id,
      idempotencyKey: randomUUID(),
      requestHash: randomUUID(),
      intentJson: intent([]) as unknown as JsonValue,
      steps: [
        {
          action: "rename",
          sourceKey,
          targetKey,
          expectedNodeType: "file",
          expectedSizeBytes: BigInt(bytes.length),
          expectedChecksum: createHash("sha256").update(bytes).digest("hex"),
        },
      ],
    });

    await expect(execute(prepared.mutation)).rejects.toBeInstanceOf(
      StorageMutationAmbiguityError,
    );
    await expect(
      db
        .selectFrom("StorageMutation")
        .select("status")
        .where("id", "=", prepared.mutation.id)
        .executeTakeFirstOrThrow(),
    ).resolves.toEqual({ status: "recovery_required" });
  });

  it.skipIf(process.platform === "win32")(
    "retries without moving bytes when source permissions block validation",
    async () => {
      const user = await createUser();
      const sourceKey = `files/${user.storageId}/permission-source.bin`;
      const targetKey = `files/${user.storageId}/permission-target.bin`;
      const sourcePath = path.join(storageRoot(), ...sourceKey.split("/"));
      const targetPath = path.join(storageRoot(), ...targetKey.split("/"));
      const bytes = Buffer.from("permission-matrix");
      await mkdir(path.dirname(sourcePath), { recursive: true });
      await writeFile(sourcePath, bytes);
      const prepared = await prepareStorageMutation({
        kind: "upload_replace",
        ownerUserId: user.id,
        idempotencyKey: randomUUID(),
        requestHash: randomUUID(),
        intentJson: intent([]) as unknown as JsonValue,
        steps: [
          {
            action: "rename",
            sourceKey,
            targetKey,
            expectedNodeType: "file",
            expectedSizeBytes: BigInt(bytes.length),
            expectedChecksum: createHash("sha256").update(bytes).digest("hex"),
          },
        ],
      });
      await chmod(sourcePath, 0);
      try {
        await expect(execute(prepared.mutation)).rejects.toThrow();
        await expect(
          (await import("node:fs/promises")).access(targetPath),
        ).rejects.toThrow();
        await expect(
          db
            .selectFrom("StorageMutation")
            .select("status")
            .where("id", "=", prepared.mutation.id)
            .executeTakeFirstOrThrow(),
        ).resolves.toEqual({ status: "retrying" });
      } finally {
        await chmod(sourcePath, 0o600);
      }
    },
  );

  it("atomically updates one thousand descendant rows", async () => {
    const user = await createUser();
    const folder = await db
      .insertInto("Folder")
      .values({ ownerUserId: user.id, name: "Files", isFilesRoot: true })
      .returningAll()
      .executeTakeFirstOrThrow();
    const files = await db
      .insertInto("File")
      .values(
        Array.from({ length: 1_000 }, (_, index) => ({
          ownerUserId: user.id,
          folderId: folder.id,
          originalName: `${index}.bin`,
          storageKey: `files/${user.storageId}/${index}.bin`,
          mimeType: "application/octet-stream",
          sizeBytes: 1n,
        })),
      )
      .returning("id")
      .execute();
    const deletedAt = "2030-07-20T12:00:00.000Z";
    const operations: StorageMetadataOperation[] = files.map((file) => ({
      action: "update",
      entityType: "file",
      entityId: file.id,
      preRevision: 0,
      data: { deletedAt },
    }));
    const prepared = await prepareStorageMutation({
      kind: "folder_trash",
      ownerUserId: user.id,
      idempotencyKey: randomUUID(),
      requestHash: randomUUID(),
      intentJson: intent(operations) as unknown as JsonValue,
      steps: [],
      entities: files.map((file) => ({
        entityType: "file",
        entityId: file.id,
        preRevision: 0,
        postRevision: 1,
      })),
    });

    await execute(prepared.mutation);

    expect(
      await countRows(
        db
          .selectFrom("File")
          .where("ownerUserId", "=", user.id)
          .where("deletedAt", "=", new Date(deletedAt))
          .where("storageRevision", "=", 1),
      ),
    ).toBe(1_000);
  });

  it("prepares a parent that guards more entities than PostgreSQL bind parameters", async () => {
    const user = await createUser();
    // A pair per entity would need 66,000 parameters; the limit is 65,535.
    const entities = Array.from({ length: 33_000 }, (_, index) => ({
      entityType: "file" as const,
      entityId: `missing-${index}`,
      preRevision: -1,
      postRevision: -1,
    }));
    const parent = await prepareStorageMutationParent({
      kind: "batch_move",
      ownerUserId: user.id,
      idempotencyKey: randomUUID(),
      requestHash: randomUUID(),
      intentJson: { version: 1, metadataOperations: [] },
      entities,
    });
    expect(parent.mutation.status).toBe("prepared");
    expect(parent.mutation.entities).toHaveLength(33_000);
  });

  it("propagates a recovery-required child to its parent and retains owner lock", async () => {
    const user = await createUser();
    const parentIntent = {
      version: 1,
      metadataOperations: [],
      destinationFolderId: "destination",
      items: [{ id: "file-1", kind: "file" }],
    };
    const parent = await prepareStorageMutationParent({
      kind: "batch_move",
      handOffToWorker: true,
      ownerUserId: user.id,
      idempotencyKey: `batch:${randomUUID()}`,
      requestHash: "parent-hash",
      intentJson: parentIntent,
    });
    const childPayload = {
      item: { id: "file-1", kind: "file" as const },
      destinationFolderId: "destination",
    };
    const child = await prepareStorageMutation({
      parentId: parent.mutation.id,
      kind: "file_move",
      ownerUserId: user.id,
      idempotencyKey: `${parent.mutation.idempotencyKey}:0`,
      requestHash: hashWorkerStorageRequest(
        buildStorageMutationChildRequestHashPayload({
          operation: "batch_move",
          ...childPayload,
        }),
      ),
      intentJson: intent([]) as unknown as JsonValue,
      resourceKeys: [],
      steps: [],
    });
    await db
      .updateTable("StorageMutation")
      .set({
        status: "recovery_required",
        recoveryRequiredAt: new Date(),
        lastError: "ambiguous child bytes",
      })
      .where("id", "=", child.mutation.id)
      .returning("id")
      .executeTakeFirstOrThrow();

    await recoverStorageMutations({
      storagePaths: storagePaths(),
      leaseOwner: `parent-recovery:${randomUUID()}`,
    });

    await expect(
      db
        .selectFrom("StorageMutation")
        .selectAll()
        .where("id", "=", parent.mutation.id)
        .executeTakeFirstOrThrow(),
    ).resolves.toMatchObject({
      status: "recovery_required",
      lastError: expect.stringContaining(child.mutation.id),
    });
    expect(
      await countRows(
        db
          .selectFrom("StorageMutationResource")
          .where("mutationId", "=", parent.mutation.id)
          .where("releasedAt", "is", null),
      ),
    ).toBe(2);
  });

  it("records an already-succeeded batch child after a parent crash gap", async () => {
    const user = await createUser();
    const item = { id: "file-1", kind: "file" as const };
    const destinationFolderId = "destination";
    const parent = await prepareStorageMutationParent({
      kind: "batch_move",
      handOffToWorker: true,
      ownerUserId: user.id,
      idempotencyKey: `batch:${randomUUID()}`,
      requestHash: "parent-hash",
      intentJson: {
        version: 1,
        metadataOperations: [],
        destinationFolderId,
        items: [item],
      },
    });
    const child = await prepareStorageMutation({
      parentId: parent.mutation.id,
      kind: "file_move",
      ownerUserId: user.id,
      idempotencyKey: `${parent.mutation.idempotencyKey}:0`,
      requestHash: hashWorkerStorageRequest(
        buildStorageMutationChildRequestHashPayload({
          operation: "batch_move",
          item,
          destinationFolderId,
        }),
      ),
      intentJson: intent([]) as unknown as JsonValue,
      resourceKeys: [],
      steps: [],
    });
    await db
      .updateTable("StorageMutation")
      .set({
        status: "succeeded",
        completedAt: new Date(),
        resultJson: toJson({ ...item, status: "moved" }),
      })
      .where("id", "=", child.mutation.id)
      .returning("id")
      .executeTakeFirstOrThrow();

    await recoverStorageMutations({
      storagePaths: storagePaths(),
      leaseOwner: `parent-recovery:${randomUUID()}`,
    });

    const recovered = await db
      .selectFrom("StorageMutation")
      .selectAll()
      .where("id", "=", parent.mutation.id)
      .executeTakeFirstOrThrow();
    expect(recovered.status).toBe("succeeded");
    expect(recovered.resultJson).toMatchObject({
      movedCount: 1,
      failedCount: 0,
      results: [{ ...item, status: "moved" }],
      // Batch moves no longer rewrite a per-item list as they go.
      children: [],
    });
  });

  it("replays finished batch children and repairs Recent only for the last one", async () => {
    const user = await createUser();
    const root = await db
      .insertInto("Folder")
      .values({ ownerUserId: user.id, name: "Files", isFilesRoot: true })
      .returningAll()
      .executeTakeFirstOrThrow();
    const files = await Promise.all(
      ["first.txt", "last.txt"].map((originalName) =>
        db
          .insertInto("File")
          .values({
            ownerUserId: user.id,
            folderId: root.id,
            originalName,
            storageKey: `files/${user.storageId}/${originalName}`,
            mimeType: "text/plain",
            sizeBytes: 1,
          })
          .returningAll()
          .executeTakeFirstOrThrow(),
      ),
    );
    const items = files.map((file) => ({ id: file.id, kind: "file" as const }));
    const destinationFolderId = root.id;
    const parent = await prepareStorageMutationParent({
      kind: "batch_move",
      handOffToWorker: true,
      ownerUserId: user.id,
      idempotencyKey: `batch:${randomUUID()}`,
      requestHash: "parent-hash",
      intentJson: {
        version: 1,
        metadataOperations: [],
        destinationFolderId,
        items,
      },
    });
    for (const [ordinal, item] of items.entries()) {
      const child = await prepareStorageMutation({
        parentId: parent.mutation.id,
        kind: "file_move",
        ownerUserId: user.id,
        idempotencyKey: `${parent.mutation.idempotencyKey}:${ordinal}`,
        requestHash: hashWorkerStorageRequest(
          buildStorageMutationChildRequestHashPayload({
            operation: "batch_move",
            item,
            destinationFolderId,
          }),
        ),
        intentJson: intent([]) as unknown as JsonValue,
        resourceKeys: [],
        steps: [],
      });
      await db
        .updateTable("StorageMutation")
        .set({
          status: "succeeded",
          completedAt: new Date(Date.now() + ordinal * 1000),
          resultJson: toJson({ ...item, status: "moved" }),
        })
        .where("id", "=", child.mutation.id)
        .returning("id")
        .executeTakeFirstOrThrow();
    }

    await recoverStorageMutations({
      storagePaths: storagePaths(),
      leaseOwner: `parent-recovery:${randomUUID()}`,
    });

    const recovered = await db
      .selectFrom("StorageMutation")
      .selectAll()
      .where("id", "=", parent.mutation.id)
      .executeTakeFirstOrThrow();
    expect(recovered.status).toBe("succeeded");
    expect(recovered.resultJson).toMatchObject({
      movedCount: 2,
      results: items.map((item) => ({ ...item, status: "moved" })),
    });
    const recent = await db
      .selectFrom("RecentFile")
      .select("fileId")
      .where("userId", "=", user.id)
      .execute();
    expect(recent).toEqual([{ fileId: files[1]!.id }]);
  });

  it("recovers a complete folder and file batch without touching unrelated branches", async () => {
    const user = await createUser();
    const root = await db
      .insertInto("Folder")
      .values({ ownerUserId: user.id, name: "Files", isFilesRoot: true })
      .returningAll()
      .executeTakeFirstOrThrow();
    const [source, destination] = await Promise.all([
      db
        .insertInto("Folder")
        .values({ ownerUserId: user.id, parentId: root.id, name: "Source" })
        .returningAll()
        .executeTakeFirstOrThrow(),
      db
        .insertInto("Folder")
        .values({
          ownerUserId: user.id,
          parentId: root.id,
          name: "Destination",
        })
        .returningAll()
        .executeTakeFirstOrThrow(),
    ]);
    await db
      .insertInto("Folder")
      .values(
        Array.from({ length: 1000 }, (_, index) => ({
          ownerUserId: user.id,
          parentId: root.id,
          name: `Unrelated ${index}`,
        })),
      )
      .execute();
    const nested = await db
      .insertInto("Folder")
      .values({ ownerUserId: user.id, parentId: source.id, name: "Nested" })
      .returningAll()
      .executeTakeFirstOrThrow();
    const bytes = Buffer.from("batch recovery keeps every byte");
    const files = Array.from({ length: 130 }, (_, index) => ({
      id: randomUUID(),
      ownerUserId: user.id,
      folderId: nested.id,
      originalName: `${index}.txt`,
      storageKey: `files/${user.storageId}/Source/Nested/${index}.txt`,
      mimeType: "text/plain",
      sizeBytes: bytes.length,
    }));
    await db.insertInto("File").values(files).execute();
    await mkdir(storagePath(`files/${user.storageId}/Source/Nested`), {
      recursive: true,
    });
    await mkdir(storagePath(`files/${user.storageId}/Destination`), {
      recursive: true,
    });
    for (const file of files)
      await writeFile(storagePath(file.storageKey), bytes);
    const loose = await db
      .insertInto("File")
      .values({
        ownerUserId: user.id,
        folderId: root.id,
        originalName: "Loose.txt",
        storageKey: `files/${user.storageId}/Loose.txt`,
        mimeType: "text/plain",
        sizeBytes: bytes.length,
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    await writeFile(storagePath(loose.storageKey), bytes);
    const parent = await prepareStorageMutationParent({
      kind: "batch_move",
      handOffToWorker: true,
      ownerUserId: user.id,
      idempotencyKey: randomUUID(),
      requestHash: randomUUID(),
      intentJson: {
        version: 1,
        metadataOperations: [],
        destinationFolderId: destination.id,
        items: [
          { id: source.id, kind: "folder" },
          { id: loose.id, kind: "file" },
        ],
      },
    });
    await recoverStorageMutations({
      storagePaths: storagePaths(),
      leaseOwner: `folder-batch:${randomUUID()}`,
    });
    expect(
      (
        await db
          .selectFrom("StorageMutation")
          .selectAll()
          .where("id", "=", parent.mutation.id)
          .executeTakeFirstOrThrow()
      ).status,
    ).toBe("succeeded");
    expect(
      (
        await db
          .selectFrom("Folder")
          .selectAll()
          .where("id", "=", source.id)
          .executeTakeFirstOrThrow()
      ).parentId,
    ).toBe(destination.id);
    expect(
      await db
        .selectFrom("Folder")
        .select("id")
        .where("parentId", "=", root.id)
        .where("name", "like", "Unrelated %")
        .execute(),
    ).toHaveLength(1000);
    const moved = await db
      .selectFrom("File")
      .selectAll()
      .where("ownerUserId", "=", user.id)
      .execute();
    expect(moved).toHaveLength(131);
    for (const file of moved) {
      expect(
        file.storageKey.startsWith(`files/${user.storageId}/Destination/`),
      ).toBe(true);
      expect(file.contentChecksum).toBe(checksumOf(bytes));
      await expectStorageBytes(file.storageKey, bytes);
    }
    await expectStorageMissing(`files/${user.storageId}/Source`);
    expect(
      (
        await db
          .selectFrom("Folder")
          .selectAll()
          .where("id", "=", destination.id)
          .executeTakeFirstOrThrow()
      ).treeSizeBytes,
    ).toBe(BigInt(131 * bytes.length));
  }, 30000);

  it("fails closed when reconstructed folder moves contain untracked files", async () => {
    const user = await createUser();
    const filesRoot = await db
      .insertInto("Folder")
      .values({ ownerUserId: user.id, name: "Files", isFilesRoot: true })
      .returningAll()
      .executeTakeFirstOrThrow();
    const [source, destination] = await Promise.all([
      db
        .insertInto("Folder")
        .values({
          ownerUserId: user.id,
          parentId: filesRoot.id,
          name: "source",
        })
        .returningAll()
        .executeTakeFirstOrThrow(),
      db
        .insertInto("Folder")
        .values({
          ownerUserId: user.id,
          parentId: filesRoot.id,
          name: "destination",
        })
        .returningAll()
        .executeTakeFirstOrThrow(),
    ]);
    const nested = await db
      .insertInto("Folder")
      .values({ ownerUserId: user.id, parentId: source.id, name: "nested" })
      .returningAll()
      .executeTakeFirstOrThrow();
    const sourceKey = `files/${user.storageId}/source`;
    const targetKey = `files/${user.storageId}/destination/source`;
    const trackedKey = `${sourceKey}/nested/tracked.bin`;
    const trackedBytes = Buffer.from("tracked");
    const tracked = await db
      .insertInto("File")
      .values({
        ownerUserId: user.id,
        folderId: nested.id,
        originalName: "tracked.bin",
        storageKey: trackedKey,
        mimeType: "application/octet-stream",
        sizeBytes: BigInt(trackedBytes.length),
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    await mkdir(path.dirname(storagePath(trackedKey)), { recursive: true });
    await writeFile(storagePath(trackedKey), trackedBytes);
    await writeFile(
      path.join(storagePath(sourceKey), "untracked.bin"),
      "private",
    );
    const parent = await prepareStorageMutationParent({
      kind: "batch_move",
      handOffToWorker: true,
      ownerUserId: user.id,
      idempotencyKey: `batch:${randomUUID()}`,
      requestHash: "parent-hash",
      intentJson: {
        version: 1,
        metadataOperations: [],
        destinationFolderId: destination.id,
        items: [{ id: source.id, kind: "folder" }],
      },
    });

    await recoverStorageMutations({
      storagePaths: storagePaths(),
      leaseOwner: `parent-recovery:${randomUUID()}`,
    });

    const child = await db
      .selectFrom("StorageMutation")
      .selectAll()
      .where("parentId", "=", parent.mutation.id)
      .executeTakeFirstOrThrow();
    expect(child.status).toBe("recovery_required");
    await expect(
      db
        .selectFrom("StorageMutationEntity")
        .select(["entityType", "entityId"])
        .where("mutationId", "=", child.id)
        .execute(),
    ).resolves.toEqual(
      expect.arrayContaining([
        { entityType: "folder", entityId: source.id },
        { entityType: "folder", entityId: nested.id },
        { entityType: "folder", entityId: destination.id },
        { entityType: "file", entityId: tracked.id },
      ]),
    );
    await expect(access(storagePath(sourceKey))).resolves.toBeUndefined();
    await expect(
      readFile(path.join(storagePath(sourceKey), "untracked.bin"), "utf8"),
    ).resolves.toBe("private");
    await expect(access(storagePath(targetKey))).rejects.toMatchObject({
      code: "ENOENT",
    });
    await expect(
      db
        .selectFrom("Folder")
        .selectAll()
        .where("id", "=", source.id)
        .executeTakeFirstOrThrow(),
    ).resolves.toMatchObject({ parentId: filesRoot.id, storageRevision: 0 });
    await expect(
      db
        .selectFrom("Folder")
        .selectAll()
        .where("id", "=", nested.id)
        .executeTakeFirstOrThrow(),
    ).resolves.toMatchObject({ parentId: source.id, storageRevision: 0 });
  });

  it("records an already-succeeded clear-trash child after a parent crash gap", async () => {
    const user = await createUser();
    const item = { id: "folder-1", kind: "folder" as const };
    const plannedItem = {
      ...item,
      deletedAt: new Date("2026-07-01T00:00:00.000Z").toISOString(),
      storageRevision: 1,
      trashEntryId: "trash-entry-1",
    };
    const parent = await prepareStorageMutationParent({
      kind: "clear_trash",
      handOffToWorker: true,
      ownerUserId: user.id,
      idempotencyKey: `clear:${randomUUID()}`,
      requestHash: "parent-hash",
      intentJson: {
        version: 1,
        metadataOperations: [],
        orderedItems: [plannedItem],
      },
    });
    const child = await prepareStorageMutation({
      parentId: parent.mutation.id,
      kind: "folder_purge",
      ownerUserId: user.id,
      idempotencyKey: `${parent.mutation.idempotencyKey}:0`,
      requestHash: hashWorkerStorageRequest(
        buildStorageMutationChildRequestHashPayload({
          operation: "clear_trash",
          item,
        }),
      ),
      intentJson: intent([]) as unknown as JsonValue,
      initialResultJson: {
        ...item,
        status: "purged",
        deletedFolderCount: 3,
        deletedFileCount: 4,
      },
      resourceKeys: [],
      steps: [],
    });
    await db
      .updateTable("StorageMutation")
      .set({
        status: "succeeded",
        completedAt: new Date(),
        resultJson: toJson({
          ...item,
          status: "purged",
          deletedFolderCount: 3,
          deletedFileCount: 4,
        }),
      })
      .where("id", "=", child.mutation.id)
      .returning("id")
      .executeTakeFirstOrThrow();

    await recoverStorageMutations({
      storagePaths: storagePaths(),
      leaseOwner: `parent-recovery:${randomUUID()}`,
    });

    const recovered = await db
      .selectFrom("StorageMutation")
      .selectAll()
      .where("id", "=", parent.mutation.id)
      .executeTakeFirstOrThrow();
    expect(recovered.status).toBe("succeeded");
    expect(recovered.resultJson).toMatchObject({
      children: [
        {
          ordinal: 0,
          childId: child.mutation.id,
          result: {
            ...item,
            status: "purged",
            deletedFolderCount: 3,
            deletedFileCount: 4,
          },
        },
      ],
    });
  });
});
