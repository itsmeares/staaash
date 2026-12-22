import { createHash, randomUUID } from "node:crypto";
import {
  access,
  link,
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import path from "node:path";

import { getDb, type JsonValue, toJson } from "@staaash/db/client";
import {
  applyStorageMutationIntentMetadata,
  prepareStorageMutation,
  type RecoverableStorageMutationIntent,
  STORAGE_MUTATION_CHUNK_SIZE,
  type StorageMetadataOperation,
} from "@staaash/db/storage-mutations";
import {
  calculateCapturedTreeManifestDigest,
  claimAndExecuteStorageMutation,
  type StorageMutationExecutionBoundary,
} from "@staaash/db/storage-mutation-executor";
import {
  applyStorageReviewChoice,
  executeReviewedStorageMutation,
  markRecoveredNoticeSeen,
  readRecoveredNotice,
  readStorageReview,
  readStorageReviewSummaries,
  refreshStorageReviewInspection,
  reviewStoppedStorageMutations,
} from "@staaash/db/storage-review";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  inject,
  it,
} from "vite-plus/test";

import { filesService } from "@/server/files/service";

import { recoverStorageMutations } from "../../worker/src/handlers/storage-mutation-recovery.js";
import { getStorageChangeView } from "./admin/storage-review";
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
const storagePath = (key: string) =>
  path.join(storageRoot(), ...key.split("/"));
const checksumOf = (bytes: Buffer) =>
  createHash("sha256").update(bytes).digest("hex");
const stop = { code: "STORAGE_RECOVERY_REQUIRED" };
const COPY_STAMP = String.raw`\(recovered, \d{4}-\d{2}-\d{2} \d{2}-\d{2}\)`;

const assertTestIsolation = () =>
  assertIsolatedPostgresTestTarget({
    databaseUrl: inject("postgresDatabaseUrl"),
    databaseName: inject("postgresDatabaseName"),
  });

const expectMissing = (key: string) =>
  expect(access(storagePath(key))).rejects.toMatchObject({ code: "ENOENT" });
const expectBytes = (key: string, bytes: Buffer) =>
  expect(readFile(storagePath(key))).resolves.toEqual(bytes);
const writeAt = async (key: string, bytes: Buffer) => {
  await mkdir(path.dirname(storagePath(key)), { recursive: true });
  await writeFile(storagePath(key), bytes);
};

const intent = (
  metadataOperations: StorageMetadataOperation[],
): RecoverableStorageMutationIntent => ({ version: 1, metadataOperations });

const statusOf = async (mutationId: string) =>
  (
    await db
      .selectFrom("StorageMutation")
      .select("status")
      .where("id", "=", mutationId)
      .executeTakeFirstOrThrow()
  ).status;

const createDrive = async () => {
  const id = randomUUID();
  const user = await db
    .insertInto("User")
    .values({
      id,
      email: `${id}@review.test`,
      storageId: `storage-${id}`,
      passwordHash: "test-only",
    })
    .returningAll()
    .executeTakeFirstOrThrow();
  const root = await db
    .insertInto("Folder")
    .values({ ownerUserId: user.id, name: "Files", isFilesRoot: true })
    .returningAll()
    .executeTakeFirstOrThrow();
  const [source, destination] = await Promise.all(
    ["Source", "Destination"].map((name) =>
      db
        .insertInto("Folder")
        .values({ ownerUserId: user.id, parentId: root.id, name })
        .returningAll()
        .executeTakeFirstOrThrow(),
    ),
  );
  await mkdir(storagePath(`files/${user.storageId}/Source`), {
    recursive: true,
  });
  await mkdir(storagePath(`files/${user.storageId}/Destination`), {
    recursive: true,
  });
  return {
    user,
    root,
    source: source!,
    destination: destination!,
    key: (relative: string) => `files/${user.storageId}/${relative}`,
  };
};

type Drive = Awaited<ReturnType<typeof createDrive>>;

const run = (
  mutationId: string,
  intentJson: unknown,
  executionHook?: (boundary: StorageMutationExecutionBoundary) => Promise<void>,
) =>
  claimAndExecuteStorageMutation({
    mutationId,
    filesRoot: storageRoot(),
    leaseOwner: `test:${randomUUID()}`,
    commitMetadata: (tx) => applyStorageMutationIntentMetadata(tx, intentJson),
    executionHook,
  });

/**
 * Source/Tree/child.bin moving to Destination/Tree, stopped by `arrange`. With
 * `bulk`, the file's update is one of over 1,000 operations stored as rows.
 */
const stopFolderMove = async (
  drive: Drive,
  arrange: (keys: { source: string; target: string }) => Promise<void>,
  { bulk = false } = {},
) => {
  const tree = await db
    .insertInto("Folder")
    .values({
      ownerUserId: drive.user.id,
      parentId: drive.source.id,
      name: "Tree",
    })
    .returningAll()
    .executeTakeFirstOrThrow();
  const bytes = Buffer.from(`tree-${tree.id}`);
  const checksum = checksumOf(bytes);
  const source = drive.key("Source/Tree");
  const target = drive.key("Destination/Tree");
  await writeAt(`${source}/child.bin`, bytes);
  const file = await db
    .insertInto("File")
    .values({
      ownerUserId: drive.user.id,
      folderId: tree.id,
      originalName: "child.bin",
      storageKey: `${source}/child.bin`,
      mimeType: "application/octet-stream",
      sizeBytes: BigInt(bytes.length),
      contentChecksum: checksum,
    })
    .returningAll()
    .executeTakeFirstOrThrow();
  const treeUpdate: StorageMetadataOperation = {
    action: "update",
    entityType: "folder",
    entityId: tree.id,
    preRevision: 0,
    data: { parentId: drive.destination.id },
  };
  const fileUpdate: StorageMetadataOperation = {
    action: "update",
    entityType: "file",
    entityId: file.id,
    preRevision: 0,
    data: { storageKey: `${target}/child.bin` },
  };
  const quotaChecks = Array.from(
    { length: bulk ? STORAGE_MUTATION_CHUNK_SIZE : 0 },
    (): StorageMetadataOperation => ({
      action: "assert_owner_quota",
      ownerUserId: drive.user.id,
      additionalBytes: "0",
    }),
  );
  const intentJson = bulk
    ? {
        ...intent([...quotaChecks, fileUpdate, treeUpdate]),
        bulkOperationsEnd: quotaChecks.length + 1,
      }
    : intent([treeUpdate, fileUpdate]);
  const { mutation } = await prepareStorageMutation({
    kind: "folder_move",
    ownerUserId: drive.user.id,
    idempotencyKey: randomUUID(),
    requestHash: randomUUID(),
    intentJson: intentJson as unknown as JsonValue,
    steps: [
      {
        action: "rename",
        sourceKey: source,
        targetKey: target,
        expectedNodeType: "directory",
        treeManifestDigest: calculateCapturedTreeManifestDigest([
          {
            kind: "file",
            relativeKey: "child.bin",
            sizeBytes: BigInt(bytes.length),
            checksum,
          },
        ]),
      },
    ],
    entities: [
      {
        entityType: "folder",
        entityId: drive.destination.id,
        preRevision: 0,
        postRevision: 0,
        beforeJson: null,
        afterJson: null,
      },
      {
        entityType: "folder",
        entityId: tree.id,
        preRevision: 0,
        postRevision: 1,
        beforeJson: { parentId: drive.source.id, name: "Tree" },
        afterJson: { parentId: drive.destination.id },
      },
      {
        entityType: "file",
        entityId: file.id,
        preRevision: 0,
        postRevision: 1,
        beforeJson: { storageKey: `${source}/child.bin` },
        afterJson: { storageKey: `${target}/child.bin` },
      },
    ],
  });
  await arrange({ source, target });
  await expect(run(mutation.id, intentJson)).rejects.toMatchObject(stop);
  return { mutationId: mutation.id, tree, file, bytes, source, target };
};

/** Source/move.bin moving to Destination/move.bin, stopped by `arrange`. */
const stopFileMove = async (
  drive: Drive,
  arrange: (keys: { source: string; target: string }) => Promise<void>,
) => {
  const bytes = Buffer.from(`file-${randomUUID()}`);
  const checksum = checksumOf(bytes);
  const source = drive.key("Source/move.bin");
  const target = drive.key("Destination/move.bin");
  await writeAt(source, bytes);
  const file = await db
    .insertInto("File")
    .values({
      ownerUserId: drive.user.id,
      folderId: drive.source.id,
      originalName: "move.bin",
      storageKey: source,
      mimeType: "application/octet-stream",
      sizeBytes: BigInt(bytes.length),
      contentChecksum: checksum,
    })
    .returningAll()
    .executeTakeFirstOrThrow();
  const intentJson = intent([
    {
      action: "update",
      entityType: "file",
      entityId: file.id,
      preRevision: 0,
      data: { folderId: drive.destination.id, storageKey: target },
    },
  ]);
  const { mutation } = await prepareStorageMutation({
    kind: "file_move",
    ownerUserId: drive.user.id,
    idempotencyKey: randomUUID(),
    requestHash: randomUUID(),
    intentJson: intentJson as unknown as JsonValue,
    steps: [
      {
        action: "rename",
        sourceKey: source,
        targetKey: target,
        expectedNodeType: "file",
        expectedSizeBytes: BigInt(bytes.length),
        expectedChecksum: checksum,
      },
    ],
    entities: [
      {
        entityType: "file",
        entityId: file.id,
        preRevision: 0,
        postRevision: 1,
        beforeJson: { folderId: drive.source.id, storageKey: source },
        afterJson: { folderId: drive.destination.id, storageKey: target },
      },
    ],
  });
  await arrange({ source, target });
  await expect(run(mutation.id, intentJson)).rejects.toMatchObject(stop);
  return { mutationId: mutation.id, file, bytes, source, target };
};

const recoveredCopiesIn = (folderId: string) =>
  Promise.all([
    db
      .selectFrom("Folder")
      .selectAll()
      .where("parentId", "=", folderId)
      .where("name", "like", "%(recovered, %")
      .execute(),
    db
      .selectFrom("File")
      .selectAll()
      .where("folderId", "=", folderId)
      .where("originalName", "like", "%(recovered, %")
      .execute(),
  ]).then(([folders, files]) => ({ folders, files }));

/** The owner opens the review page, then picks a choice. */
const choose = async (
  mutationId: string,
  choice: Parameters<typeof applyStorageReviewChoice>[0]["choice"],
  byUserId: string,
) => {
  const inspection = await refreshStorageReviewInspection({
    mutationId,
    filesRoot: storageRoot(),
  });
  const result = await applyStorageReviewChoice({
    mutationId,
    choice,
    seen: inspection?.seen ?? null,
    filesRoot: storageRoot(),
    byUserId,
  });
  if (result.outcome !== "resumed") return result;
  await executeReviewedStorageMutation({
    mutationId,
    filesRoot: storageRoot(),
    leaseOwner: `test:${randomUUID()}`,
  });
  return result;
};

const autoFix = async () => {
  await reviewStoppedStorageMutations({ filesRoot: storageRoot() });
  await recoverStorageMutations({ storagePaths: storagePaths() });
};

beforeAll(async () => {
  assertTestIsolation();
  await mkdir(storageRoot(), { recursive: true });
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

beforeEach(async () => {
  assertTestIsolation();
  await db.deleteFrom("StorageMutation").execute();
  await db.deleteFrom("User").execute();
  for (const entry of await readdir(storageRoot())) {
    await rm(path.join(storageRoot(), entry), { recursive: true, force: true });
  }
});

afterAll(async () => {
  await db.destroy();
});

describe("storage review", () => {
  it("finishes a move by itself when only empty folders are left behind", async () => {
    const drive = await createDrive();
    const stopped = await stopFolderMove(drive, async ({ source, target }) => {
      await rename(storagePath(source), storagePath(target));
      await mkdir(storagePath(`${source}/empty/deeper`), { recursive: true });
    });

    await autoFix();

    expect(await statusOf(stopped.mutationId)).toBe("succeeded");
    await expectMissing(stopped.source);
    await expectBytes(`${stopped.target}/child.bin`, stopped.bytes);
    await expect(
      db
        .selectFrom("Folder")
        .selectAll()
        .where("id", "=", stopped.tree.id)
        .executeTakeFirstOrThrow(),
    ).resolves.toMatchObject({ parentId: drive.destination.id });
    const review = await readStorageReview(stopped.mutationId);
    expect(review?.review.fixes).toEqual([
      expect.objectContaining({
        choice: "finish",
        automatic: true,
        kept: [],
        removedEmptyFolders: 1,
      }),
    ]);
    await expect(readRecoveredNotice(drive.user.id)).resolves.toEqual({
      ids: [stopped.mutationId],
      items: [],
    });
    await markRecoveredNoticeSeen(drive.user.id, [stopped.mutationId]);
    await expect(readRecoveredNotice(drive.user.id)).resolves.toBeNull();
  });

  it("keeps files left in the old place as a recovered copy", async () => {
    const drive = await createDrive();
    const extra = Buffer.from("written after the move started");
    const stopped = await stopFolderMove(drive, async ({ source, target }) => {
      await rename(storagePath(source), storagePath(target));
      await writeAt(`${source}/notes.txt`, extra);
    });
    // A kept copy may put the person over their limit; it is still their file.
    await db
      .updateTable("User")
      .set({ storageLimitBytes: 1n })
      .where("id", "=", drive.user.id)
      .returning("id")
      .executeTakeFirstOrThrow();

    await autoFix();

    expect(await statusOf(stopped.mutationId)).toBe("succeeded");
    await expectBytes(`${stopped.target}/child.bin`, stopped.bytes);
    const copies = await recoveredCopiesIn(drive.source.id);
    expect(copies.folders).toHaveLength(1);
    const copy = copies.folders[0]!;
    expect(copy.name).toMatch(new RegExp(`^Tree ${COPY_STAMP}$`));
    await expectMissing(stopped.source);
    await expectBytes(drive.key(`Source/${copy.name}/notes.txt`), extra);
    await expect(
      db
        .selectFrom("File")
        .selectAll()
        .where("folderId", "=", copy.id)
        .executeTakeFirstOrThrow(),
    ).resolves.toMatchObject({
      originalName: "notes.txt",
      storageKey: drive.key(`Source/${copy.name}/notes.txt`),
      sizeBytes: BigInt(extra.length),
      contentChecksum: checksumOf(extra),
    });
    await expect(readRecoveredNotice(drive.user.id)).resolves.toEqual({
      ids: [stopped.mutationId],
      items: [
        {
          id: copy.id,
          kind: "folder",
          name: copy.name,
          folderId: drive.source.id,
        },
      ],
    });
  });

  it("keeps an unknown file in the way as a copy and finishes the move", async () => {
    const drive = await createDrive();
    const unknown = Buffer.from("someone else's file");
    const stopped = await stopFileMove(drive, async ({ target }) => {
      await writeAt(target, unknown);
    });
    const looked = await refreshStorageReviewInspection({
      mutationId: stopped.mutationId,
      filesRoot: storageRoot(),
    });
    expect(looked?.choices.map((choice) => choice.id)).toEqual(["finish"]);

    await autoFix();

    expect(await statusOf(stopped.mutationId)).toBe("succeeded");
    await expectMissing(stopped.source);
    await expectBytes(stopped.target, stopped.bytes);
    await expect(
      db
        .selectFrom("File")
        .selectAll()
        .where("id", "=", stopped.file.id)
        .executeTakeFirstOrThrow(),
    ).resolves.toMatchObject({ storageKey: stopped.target });
    const { files } = await recoveredCopiesIn(drive.destination.id);
    expect(files).toHaveLength(1);
    expect(files[0]!.originalName).toMatch(
      new RegExp(`^move ${COPY_STAMP}\\.bin$`),
    );
    await expectBytes(files[0]!.storageKey, unknown);
  });

  it("reaches a change it can fix behind ones waiting for the owner", async () => {
    const drive = await createDrive();
    const waiting = await stopFolderMove(drive, async ({ source, target }) => {
      await rename(storagePath(source), storagePath(target));
      await writeFile(storagePath(`${target}/child.bin`), "new place");
      await writeAt(`${source}/child.bin`, Buffer.from("old place"));
    });
    await refreshStorageReviewInspection({
      mutationId: waiting.mutationId,
      filesRoot: storageRoot(),
    });
    // Another person's drive, so the waiting change holds none of its folders.
    const fixable = await stopFileMove(
      await createDrive(),
      async ({ target }) => {
        await writeAt(target, Buffer.from("someone else's file"));
      },
    );

    await reviewStoppedStorageMutations({ filesRoot: storageRoot(), take: 1 });

    expect(await statusOf(waiting.mutationId)).toBe("recovery_required");
    expect(await statusOf(fixable.mutationId)).toBe("retrying");
  });

  it("counts folders too before it offers to keep a copy", async () => {
    const drive = await createDrive();
    const stopped = await stopFileMove(drive, async ({ target }) => {
      await writeAt(`${target}/one.txt`, Buffer.from("one file"));
      for (let index = 0; index < 1_000; index += 1) {
        await mkdir(storagePath(`${target}/folder-${index}`));
      }
    });

    const inspection = await refreshStorageReviewInspection({
      mutationId: stopped.mutationId,
      filesRoot: storageRoot(),
    });

    expect(inspection).toMatchObject({ group: "in_the_way", tooBig: true });
    expect(inspection?.choices).toEqual([]);
  });

  it("skips a change that waits for its keep change", async () => {
    const drive = await createDrive();
    const waiting = await stopFileMove(drive, async ({ target }) => {
      await writeAt(target, Buffer.from("in the way"));
    });
    const { recoveryRequiredAt } = await db
      .selectFrom("StorageMutation")
      .selectAll()
      .where("id", "=", waiting.mutationId)
      .executeTakeFirstOrThrow();
    await prepareStorageMutation({
      kind: "storage_review_keep",
      ownerUserId: drive.user.id,
      idempotencyKey: `storage-review-keep:${waiting.mutationId}:0`,
      requestHash: randomUUID(),
      intentJson: intent([]) as unknown as JsonValue,
      steps: [],
      sharedWithMutationId: waiting.mutationId,
      sharedWithStoppedAt: recoveryRequiredAt,
    });
    const fixable = await stopFileMove(
      await createDrive(),
      async ({ target }) => {
        await writeAt(target, Buffer.from("someone else's file"));
      },
    );

    await reviewStoppedStorageMutations({ filesRoot: storageRoot(), take: 1 });

    expect(await statusOf(waiting.mutationId)).toBe("recovery_required");
    expect(await statusOf(fixable.mutationId)).toBe("retrying");
  });

  it("moves a change it could not fix to the back of the queue", async () => {
    const drive = await createDrive();
    const blocked = await stopFileMove(drive, async ({ target }) => {
      await writeAt(target, Buffer.from("in the way"));
    });
    const looked = await refreshStorageReviewInspection({
      mutationId: blocked.mutationId,
      filesRoot: storageRoot(),
    });
    // Another change holds the name the copy would get, so the keep waits.
    await prepareStorageMutation({
      kind: "file_rename",
      ownerUserId: drive.user.id,
      idempotencyKey: randomUUID(),
      requestHash: randomUUID(),
      intentJson: intent([]) as unknown as JsonValue,
      steps: [
        {
          action: "mkdir",
          targetKey: drive.key(`Destination/${looked!.choices[0]!.copyName}`),
        },
      ],
    });
    const fixable = await stopFileMove(
      await createDrive(),
      async ({ target }) => {
        await writeAt(target, Buffer.from("someone else's file"));
      },
    );

    await reviewStoppedStorageMutations({ filesRoot: storageRoot(), take: 1 });
    expect(await statusOf(blocked.mutationId)).toBe("recovery_required");
    expect(await statusOf(fixable.mutationId)).toBe("recovery_required");

    await reviewStoppedStorageMutations({ filesRoot: storageRoot(), take: 1 });
    expect(await statusOf(fixable.mutationId)).toBe("retrying");
  });

  it("says Keep is too big instead of offering it again", async () => {
    const drive = await createDrive();
    const stopped = await stopFolderMove(drive, async ({ source, target }) => {
      await rename(storagePath(source), storagePath(target));
      for (let index = 0; index < 1_001; index += 1) {
        await mkdir(storagePath(`${target}/folder-${index}`));
      }
    });

    const result = await choose(stopped.mutationId, "keep", drive.user.id);

    expect(result).toMatchObject({
      outcome: "changed",
      inspection: { group: "changed", tooBig: true },
    });
    const saved = await readStorageReview(stopped.mutationId);
    expect(saved?.review.inspection).toMatchObject({ tooBig: true });
    expect(
      saved?.review.inspection?.choices.map((choice) => choice.id),
    ).not.toContain("keep");

    // A new check of the same disk does not bring Keep back, and Undo, which
    // refreshes the same folder, is refused the same way.
    await expect(
      choose(stopped.mutationId, "undo", drive.user.id),
    ).resolves.toMatchObject({ outcome: "changed" });
    const after = await readStorageReview(stopped.mutationId);
    expect(after?.review.inspection?.tooBigChoices).toEqual(["keep", "undo"]);
    expect(
      after?.review.inspection?.choices.map((choice) => choice.id),
    ).toEqual(["retry"]);
    expect(await statusOf(stopped.mutationId)).toBe("recovery_required");
  });

  it("lists ten leftovers and still checks every one", async () => {
    const drive = await createDrive();
    const keys = Array.from({ length: 11 }, (_, index) =>
      drive.key(`Source/left-${String(index).padStart(2, "0")}.bin`),
    );
    for (const key of keys) await writeAt(key, Buffer.from(key));
    const { mutation } = await prepareStorageMutation({
      kind: "legacy_recovery",
      ownerUserId: drive.user.id,
      idempotencyKey: randomUUID(),
      requestHash: randomUUID(),
      intentJson: intent([]) as unknown as JsonValue,
      steps: keys.map((key) => ({
        action: "delete_file" as const,
        targetKey: key,
      })),
    });
    await db
      .updateTable("StorageMutation")
      .set({ status: "recovery_required", recoveryRequiredAt: new Date() })
      .where("id", "=", mutation.id)
      .returning("id")
      .executeTakeFirstOrThrow();
    const check = () =>
      refreshStorageReviewInspection({
        mutationId: mutation.id,
        filesRoot: storageRoot(),
      });

    const first = await check();
    expect(first?.places).toHaveLength(10);
    expect(first?.morePlaces).toBe(1);

    await writeFile(storagePath(keys[10]!), "the eleventh, changed");
    expect((await check())?.seen).not.toBe(first?.seen);
  });

  it("keeps a deep leftover higher up when its copy would not fit", async () => {
    const drive = await createDrive();
    let deep = "";
    const stopped = await stopFolderMove(drive, async ({ source, target }) => {
      await rename(storagePath(source), storagePath(target));
      // 4,070 bytes in all: fits where it is, but not with the 30-byte
      // " (recovered, …)" suffix next to it. The drive's top is 7 bytes shorter.
      let remaining = 4_070 - Buffer.byteLength(storagePath(source)) - 1;
      const parts: string[] = [];
      while (remaining > 201) {
        parts.push("d".repeat(200));
        remaining -= 201;
      }
      parts.push("f".repeat(remaining));
      deep = parts.join("/");
      await writeAt(`${source}/${deep}`, Buffer.from("deep inside"));
    });

    await autoFix();

    expect(await statusOf(stopped.mutationId)).toBe("succeeded");
    expect((await recoveredCopiesIn(drive.source.id)).folders).toHaveLength(0);
    const [copy] = (await recoveredCopiesIn(drive.root.id)).folders;
    expect(copy?.name).toMatch(new RegExp(`^Tree ${COPY_STAMP}$`));
    await expectBytes(
      drive.key(`${copy!.name}/${deep}`),
      Buffer.from("deep inside"),
    );
  });

  it("keeps both copies when the owner finishes a move where neither copy matches", async () => {
    const drive = await createDrive();
    const newer = Buffer.from("changed at the new place");
    const older = Buffer.from("changed at the old place");
    const stopped = await stopFolderMove(drive, async ({ source, target }) => {
      await rename(storagePath(source), storagePath(target));
      await writeFile(storagePath(`${target}/child.bin`), newer);
      await writeAt(`${source}/child.bin`, older);
    });
    await reviewStoppedStorageMutations({ filesRoot: storageRoot() });
    expect(await statusOf(stopped.mutationId)).toBe("recovery_required");

    await expect(
      choose(stopped.mutationId, "finish", drive.user.id),
    ).resolves.toMatchObject({ outcome: "resumed" });

    expect(await statusOf(stopped.mutationId)).toBe("succeeded");
    await expect(
      db
        .selectFrom("File")
        .selectAll()
        .where("id", "=", stopped.file.id)
        .executeTakeFirstOrThrow(),
    ).resolves.toMatchObject({
      storageKey: `${stopped.target}/child.bin`,
      sizeBytes: BigInt(newer.length),
      contentChecksum: checksumOf(newer),
    });
    await expectBytes(`${stopped.target}/child.bin`, newer);
    const copy = (await recoveredCopiesIn(drive.source.id)).folders[0]!;
    await expectBytes(drive.key(`Source/${copy.name}/child.bin`), older);
    const review = await readStorageReview(stopped.mutationId);
    expect(review?.review.fixes.at(-1)).toMatchObject({
      choice: "finish",
      automatic: false,
      byUserId: drive.user.id,
    });
  });

  it("shows the owner no names from inside Locked", async () => {
    const drive = await createDrive();
    // The trigger marks Source and the tree made inside it as Locked.
    await db
      .updateTable("Folder")
      .set({ isLockedRoot: true })
      .where("id", "=", drive.source.id)
      .returning("id")
      .executeTakeFirstOrThrow();
    const stopped = await stopFolderMove(drive, async ({ source, target }) => {
      await rename(storagePath(source), storagePath(target));
      await writeFile(storagePath(`${target}/child.bin`), Buffer.from("new"));
      await writeAt(`${source}/child.bin`, Buffer.from("old"));
    });
    await reviewStoppedStorageMutations({ filesRoot: storageRoot() });

    const review = (await readStorageReview(stopped.mutationId))!.review;
    expect(review.inspection?.itemName).toBe("Locked item");
    expect(review.inspection?.places.map((place) => place.label)).toEqual(
      review.inspection?.places.map(() => "Files / … / Locked item"),
    );
    const summary = (
      await readStorageReviewSummaries([stopped.mutationId])
    ).get(stopped.mutationId);
    expect(JSON.stringify([review, summary])).not.toMatch(
      /Tree|child\.bin|Source|Destination/,
    );
  });

  it("undoes a move, keeps the new copy, and ends the change as aborted", async () => {
    const drive = await createDrive();
    const newer = Buffer.from("changed at the new place");
    const older = Buffer.from("changed at the old place");
    const stopped = await stopFolderMove(drive, async ({ source, target }) => {
      await rename(storagePath(source), storagePath(target));
      await writeFile(storagePath(`${target}/child.bin`), newer);
      await writeAt(`${source}/child.bin`, older);
    });

    await expect(
      choose(stopped.mutationId, "undo", drive.user.id),
    ).resolves.toMatchObject({ outcome: "resumed" });

    expect(await statusOf(stopped.mutationId)).toBe("aborted");
    await expect(
      db
        .selectFrom("Folder")
        .selectAll()
        .where("id", "=", stopped.tree.id)
        .executeTakeFirstOrThrow(),
    ).resolves.toMatchObject({ parentId: drive.source.id });
    await expect(
      db
        .selectFrom("File")
        .selectAll()
        .where("id", "=", stopped.file.id)
        .executeTakeFirstOrThrow(),
    ).resolves.toMatchObject({
      storageKey: `${stopped.source}/child.bin`,
      contentChecksum: checksumOf(older),
    });
    await expectBytes(`${stopped.source}/child.bin`, older);
    const copy = (await recoveredCopiesIn(drive.destination.id)).folders[0]!;
    expect(copy.name).toMatch(new RegExp(`^Tree ${COPY_STAMP}$`));
    await expectBytes(drive.key(`Destination/${copy.name}/child.bin`), newer);
  });

  it("keeps a file that changed after the move as it is now", async () => {
    const drive = await createDrive();
    const changed = Buffer.from("edited by hand on the server");
    const stopped = await stopFileMove(drive, async ({ source, target }) => {
      await mkdir(path.dirname(storagePath(target)), { recursive: true });
      await rename(storagePath(source), storagePath(target));
      await writeFile(storagePath(target), changed);
    });
    await reviewStoppedStorageMutations({ filesRoot: storageRoot() });
    expect(await statusOf(stopped.mutationId)).toBe("recovery_required");

    await choose(stopped.mutationId, "keep", drive.user.id);

    expect(await statusOf(stopped.mutationId)).toBe("succeeded");
    await expect(
      db
        .selectFrom("File")
        .selectAll()
        .where("id", "=", stopped.file.id)
        .executeTakeFirstOrThrow(),
    ).resolves.toMatchObject({
      folderId: drive.destination.id,
      storageKey: stopped.target,
      sizeBytes: BigInt(changed.length),
      contentChecksum: checksumOf(changed),
    });
  });

  it("keeps a moved folder that changed again after the first Keep", async () => {
    const drive = await createDrive();
    const first = Buffer.from("added after the move");
    const second = Buffer.from("added after the first keep");
    const stopped = await stopFolderMove(drive, async ({ source, target }) => {
      await rename(storagePath(source), storagePath(target));
      await writeAt(`${target}/Inner/first.txt`, first);
    });
    const looked = await refreshStorageReviewInspection({
      mutationId: stopped.mutationId,
      filesRoot: storageRoot(),
    });
    await expect(
      applyStorageReviewChoice({
        mutationId: stopped.mutationId,
        choice: "keep",
        seen: looked?.seen ?? null,
        filesRoot: storageRoot(),
        byUserId: drive.user.id,
      }),
    ).resolves.toMatchObject({ outcome: "resumed" });
    await writeAt(`${stopped.target}/Inner/second.txt`, second);
    await executeReviewedStorageMutation({
      mutationId: stopped.mutationId,
      filesRoot: storageRoot(),
      leaseOwner: `test:${randomUUID()}`,
    }).catch(() => null);
    expect(await statusOf(stopped.mutationId)).toBe("recovery_required");

    await choose(stopped.mutationId, "keep", drive.user.id);

    expect(await statusOf(stopped.mutationId)).toBe("succeeded");
    const inner = await db
      .selectFrom("Folder")
      .selectAll()
      .where("parentId", "=", stopped.tree.id)
      .where("name", "=", "Inner")
      .executeTakeFirstOrThrow();
    await expect(
      db
        .selectFrom("File")
        .select(["originalName", "storageKey"])
        .where("folderId", "=", inner.id)
        .orderBy("originalName")
        .execute(),
    ).resolves.toEqual([
      {
        originalName: "first.txt",
        storageKey: `${stopped.target}/Inner/first.txt`,
      },
      {
        originalName: "second.txt",
        storageKey: `${stopped.target}/Inner/second.txt`,
      },
    ]);
  });

  // The change was planned, then these landed in the folder, then it took its
  // locks and the server stopped before the first step.
  describe.each(["renameFolder", "moveFolder", "trashFolder"] as const)(
    "%s of a folder that got new items just before",
    (change) => {
      const stopChange = async () => {
        const drive = await createDrive();
        const folderId = drive.source.id;
        const bytes = Buffer.from(`known-${randomUUID()}`);
        const addFile = async (parentId: string, relative: string) => {
          await writeAt(drive.key(relative), bytes);
          await db
            .insertInto("File")
            .values({
              ownerUserId: drive.user.id,
              folderId: parentId,
              originalName: path.basename(relative),
              storageKey: drive.key(relative),
              mimeType: "text/plain",
              sizeBytes: BigInt(bytes.length),
              contentChecksum: checksumOf(bytes),
            })
            .execute();
        };
        await addFile(folderId, "Source/planned.txt");
        let mutationId = "";
        const crash = new Error("The server stopped.");
        await expect(
          filesService[change]({
            actorRole: "member",
            actorUserId: drive.user.id,
            folderId,
            name: "Renamed",
            destinationFolderId: drive.destination.id,
            onStorageMutationPrepared: (id) => {
              mutationId = id;
              throw crash;
            },
          }),
        ).rejects.toBe(crash);
        await addFile(folderId, "Source/late.txt");
        const inner = await db
          .insertInto("Folder")
          .values({
            ownerUserId: drive.user.id,
            parentId: folderId,
            name: "Inner",
          })
          .returning("id")
          .executeTakeFirstOrThrow();
        await addFile(inner.id, "Source/Inner/deep.txt");
        await db
          .updateTable("StorageMutation")
          .set({ attemptCount: 1 })
          .where("id", "=", mutationId)
          .execute();
        await executeReviewedStorageMutation({
          mutationId,
          filesRoot: storageRoot(),
          leaseOwner: `test:${randomUUID()}`,
        }).catch(() => null);
        expect(await statusOf(mutationId)).toBe("recovery_required");
        return { drive, folderId, mutationId, bytes, inner };
      };
      const filesBelow = async (stopped: { drive: Drive }) =>
        db
          .selectFrom("File")
          .select(["id", "storageKey", "deletedAt"])
          .where("ownerUserId", "=", stopped.drive.user.id)
          .orderBy("originalName")
          .execute();

      it("goes back with every file when the owner picks Undo", async () => {
        const stopped = await stopChange();
        const before = await filesBelow(stopped);

        await choose(stopped.mutationId, "undo", stopped.drive.user.id);

        expect(await statusOf(stopped.mutationId)).toBe("aborted");
        expect(await filesBelow(stopped)).toEqual(before);
        for (const { storageKey } of before) {
          await expectBytes(storageKey, stopped.bytes);
        }
      });

      it("finishes with every file when the owner picks Keep", async () => {
        const stopped = await stopChange();

        await choose(stopped.mutationId, "keep", stopped.drive.user.id);

        expect(await statusOf(stopped.mutationId)).toBe("succeeded");
        const files = await filesBelow(stopped);
        expect(files).toHaveLength(3);
        const trashed = change === "trashFolder";
        for (const { storageKey, deletedAt } of files) {
          await expectBytes(storageKey, stopped.bytes);
          expect(storageKey.startsWith(stopped.drive.key("Source/"))).toBe(
            false,
          );
          expect(deletedAt !== null).toBe(trashed);
        }
        const folders = await db
          .selectFrom("Folder")
          .select(["trashEntryId", "deletedAt"])
          .where("id", "in", [stopped.folderId, stopped.inner.id])
          .execute();
        expect(new Set(folders.map((row) => row.trashEntryId)).size).toBe(1);
        expect(folders.every((row) => !!row.deletedAt === trashed)).toBe(true);
        await expect(
          countRows(
            db
              .selectFrom("Folder")
              .where("name", "=", "Inner")
              .where("parentId", "=", stopped.folderId),
          ),
        ).resolves.toBe(1);

        // The way back out of the trash.
        if (!trashed) return;
        await filesService.restoreFolder({
          actorRole: "member",
          actorUserId: stopped.drive.user.id,
          folderId: stopped.folderId,
        });
        const restored = await filesBelow(stopped);
        expect(restored).toHaveLength(3);
        for (const { storageKey, deletedAt } of restored) {
          await expectBytes(storageKey, stopped.bytes);
          expect(deletedAt).toBeNull();
        }
      });

      it.runIf(change === "trashFolder")(
        "can be deleted for good after the owner picks Keep",
        async () => {
          const stopped = await stopChange();
          await choose(stopped.mutationId, "keep", stopped.drive.user.id);

          await filesService.clearTrash({
            actorRole: "member",
            actorUserId: stopped.drive.user.id,
          });

          expect(await filesBelow(stopped)).toEqual([]);
        },
      );
    },
  );

  it("keeps a large moved folder whose file changed after the move", async () => {
    const drive = await createDrive();
    const changed = Buffer.from("edited by hand on the server");
    const stopped = await stopFolderMove(
      drive,
      async ({ source, target }) => {
        await rename(storagePath(source), storagePath(target));
        await writeFile(storagePath(`${target}/child.bin`), changed);
      },
      { bulk: true },
    );

    await choose(stopped.mutationId, "keep", drive.user.id);

    expect(await statusOf(stopped.mutationId)).toBe("succeeded");
    await expect(
      db
        .selectFrom("File")
        .selectAll()
        .where("id", "=", stopped.file.id)
        .executeTakeFirstOrThrow(),
    ).resolves.toMatchObject({
      storageKey: `${stopped.target}/child.bin`,
      sizeBytes: BigInt(changed.length),
      contentChecksum: checksumOf(changed),
    });
  });

  it("removes a lost large folder without running its stored operations", async () => {
    const drive = await createDrive();
    const stopped = await stopFolderMove(
      drive,
      async ({ source }) => {
        await rm(storagePath(source), { recursive: true });
      },
      { bulk: true },
    );

    await choose(stopped.mutationId, "remove", drive.user.id);

    expect(await statusOf(stopped.mutationId)).toBe("succeeded");
    await expect(
      db
        .selectFrom("File")
        .selectAll()
        .where("id", "=", stopped.file.id)
        .executeTakeFirst(),
    ).resolves.toBeUndefined();
    expect(
      await countRows(
        db
          .selectFrom("StorageMutationOperation")
          .where("mutationId", "=", stopped.mutationId),
      ),
    ).toBe(0);
  });

  it("removes a file that is in neither place only when the owner chooses it", async () => {
    const drive = await createDrive();
    const stopped = await stopFileMove(drive, async ({ source, target }) => {
      await rm(storagePath(source));
      await mkdir(path.dirname(storagePath(target)), { recursive: true });
    });
    await reviewStoppedStorageMutations({ filesRoot: storageRoot() });
    expect(await statusOf(stopped.mutationId)).toBe("recovery_required");
    const review = await readStorageReview(stopped.mutationId);
    expect(review?.review.inspection).toMatchObject({
      group: "no_copy",
      auto: null,
      choices: [{ id: "remove" }, { id: "retry" }],
    });

    await choose(stopped.mutationId, "remove", drive.user.id);

    expect(await statusOf(stopped.mutationId)).toBe("succeeded");
    await expect(
      db
        .selectFrom("File")
        .selectAll()
        .where("id", "=", stopped.file.id)
        .executeTakeFirst(),
    ).resolves.toBeUndefined();
  });

  it("removes a lost folder with everything inside, and nothing else", async () => {
    const drive = await createDrive();
    let inner = "";
    const stopped = await stopFolderMove(drive, async ({ source }) => {
      const tree = await db
        .selectFrom("Folder")
        .selectAll()
        .where("name", "=", "Tree")
        .executeTakeFirstOrThrow();
      inner = (
        await db
          .insertInto("Folder")
          .values({
            ownerUserId: drive.user.id,
            parentId: tree.id,
            name: "Inner",
          })
          .returningAll()
          .executeTakeFirstOrThrow()
      ).id;
      await rm(storagePath(source), { recursive: true });
    });

    await choose(stopped.mutationId, "remove", drive.user.id);

    expect(await statusOf(stopped.mutationId)).toBe("succeeded");
    expect(
      await countRows(
        db.selectFrom("Folder").where("id", "in", [stopped.tree.id, inner]),
      ),
    ).toBe(0);
    await expect(
      db
        .selectFrom("File")
        .selectAll()
        .where("id", "=", stopped.file.id)
        .executeTakeFirst(),
    ).resolves.toBeUndefined();
    await expect(
      db
        .selectFrom("Folder")
        .selectAll()
        .where("id", "=", drive.destination.id)
        .executeTakeFirstOrThrow(),
    ).resolves.toMatchObject({ parentId: drive.root.id, deletedAt: null });
  });

  it("refuses a choice when the disk changed after the owner looked", async () => {
    const drive = await createDrive();
    const newer = Buffer.from("changed at the new place");
    const stopped = await stopFolderMove(drive, async ({ source, target }) => {
      await rename(storagePath(source), storagePath(target));
      await writeFile(storagePath(`${target}/child.bin`), newer);
      await writeAt(`${source}/child.bin`, Buffer.from("old place"));
    });
    const looked = await refreshStorageReviewInspection({
      mutationId: stopped.mutationId,
      filesRoot: storageRoot(),
    });
    await rm(storagePath(stopped.source), { recursive: true });

    await expect(
      applyStorageReviewChoice({
        mutationId: stopped.mutationId,
        choice: "finish",
        seen: looked?.seen ?? null,
        filesRoot: storageRoot(),
        byUserId: drive.user.id,
      }),
    ).resolves.toMatchObject({
      outcome: "changed",
      inspection: { group: "changed" },
    });
    expect(await statusOf(stopped.mutationId)).toBe("recovery_required");
    await expectBytes(`${stopped.target}/child.bin`, newer);
  });

  it("refuses a choice when a copy changed but the diagnosis did not", async () => {
    const drive = await createDrive();
    const stopped = await stopFolderMove(drive, async ({ source, target }) => {
      await rename(storagePath(source), storagePath(target));
      await writeFile(storagePath(`${target}/child.bin`), "new place");
      await writeAt(`${source}/child.bin`, Buffer.from("old place"));
    });
    const looked = await refreshStorageReviewInspection({
      mutationId: stopped.mutationId,
      filesRoot: storageRoot(),
    });
    await writeFile(
      storagePath(`${stopped.source}/child.bin`),
      "old place, edited again",
    );

    await expect(
      applyStorageReviewChoice({
        mutationId: stopped.mutationId,
        choice: "finish",
        seen: looked?.seen ?? null,
        filesRoot: storageRoot(),
        byUserId: drive.user.id,
      }),
    ).resolves.toMatchObject({
      outcome: "changed",
      inspection: { group: "two_copies" },
    });
    expect(await statusOf(stopped.mutationId)).toBe("recovery_required");
  });

  it("never touches a folder with a shortcut inside", async () => {
    const drive = await createDrive();
    const stopped = await stopFolderMove(drive, async ({ source, target }) => {
      await rename(storagePath(source), storagePath(target));
      await mkdir(storagePath(source));
      await symlink("/etc", storagePath(`${source}/link`));
    });

    await autoFix();

    expect(await statusOf(stopped.mutationId)).toBe("recovery_required");
    const review = await readStorageReview(stopped.mutationId);
    expect(review?.review.inspection).toMatchObject({
      group: "unsafe",
      unsafeReason: "shortcut_inside",
      choices: [{ id: "retry" }],
    });
    expect(review?.review.fixes).toEqual([]);
  });

  it("finishes a fix after the process that started it stops", async () => {
    const drive = await createDrive();
    const extra = Buffer.from("left behind");
    const stopped = await stopFolderMove(drive, async ({ source, target }) => {
      await rename(storagePath(source), storagePath(target));
      await writeAt(`${source}/notes.txt`, extra);
    });
    const looked = await refreshStorageReviewInspection({
      mutationId: stopped.mutationId,
      filesRoot: storageRoot(),
    });
    await expect(
      applyStorageReviewChoice({
        mutationId: stopped.mutationId,
        choice: "finish",
        seen: looked?.seen ?? null,
        filesRoot: storageRoot(),
        byUserId: drive.user.id,
      }),
    ).resolves.toMatchObject({ outcome: "resumed" });
    expect(await statusOf(stopped.mutationId)).toBe("retrying");

    await recoverStorageMutations({ storagePaths: storagePaths() });

    expect(await statusOf(stopped.mutationId)).toBe("succeeded");
    await expectBytes(`${stopped.target}/child.bin`, stopped.bytes);
  });

  it("keeps changed bytes a permanent delete would remove, and offers no Undo", async () => {
    const drive = await createDrive();
    const bytes = Buffer.from("in the trash");
    const changed = Buffer.from("changed in quarantine");
    const mutationId = randomUUID();
    const sourceKey = `.trash/${drive.user.storageId}/files/old.bin`;
    const quarantineKey = `tmp/quarantine/${mutationId}/blob`;
    await writeAt(sourceKey, bytes);
    const file = await db
      .insertInto("File")
      .values({
        ownerUserId: drive.user.id,
        folderId: drive.root.id,
        originalName: "old.bin",
        storageKey: sourceKey,
        mimeType: "application/octet-stream",
        sizeBytes: BigInt(bytes.length),
        contentChecksum: checksumOf(bytes),
        deletedAt: new Date(),
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    const intentJson = intent([
      {
        action: "delete",
        entityType: "file",
        entityId: file.id,
        preRevision: 0,
      },
    ]);
    const expected = {
      expectedNodeType: "file" as const,
      expectedSizeBytes: BigInt(bytes.length),
      expectedChecksum: checksumOf(bytes),
    };
    await prepareStorageMutation({
      id: mutationId,
      kind: "file_purge",
      ownerUserId: drive.user.id,
      idempotencyKey: randomUUID(),
      requestHash: randomUUID(),
      intentJson: intentJson as unknown as JsonValue,
      steps: [
        { action: "rename", sourceKey, targetKey: quarantineKey, ...expected },
        { action: "delete_file", targetKey: quarantineKey, ...expected },
      ],
      entities: [
        {
          entityType: "file",
          entityId: file.id,
          preRevision: 0,
          postRevision: 1,
          beforeJson: { storageKey: sourceKey },
          afterJson: null,
        },
      ],
    });
    await expect(
      run(mutationId, intentJson, async (boundary) => {
        if (boundary === "finalization_started") {
          await writeFile(storagePath(quarantineKey), changed);
        }
      }),
    ).rejects.toMatchObject(stop);

    await refreshStorageReviewInspection({
      mutationId,
      filesRoot: storageRoot(),
    });
    const review = await readStorageReview(mutationId);
    expect(review?.review.inspection?.choices.map((c) => c.id)).not.toContain(
      "undo",
    );

    await autoFix();

    expect(await statusOf(mutationId)).toBe("succeeded");
    await expectMissing(quarantineKey);
    const { files } = await recoveredCopiesIn(drive.root.id);
    expect(files).toHaveLength(1);
    expect(files[0]).toMatchObject({ deletedAt: null });
    expect(files[0]!.originalName).toMatch(
      new RegExp(`^old ${COPY_STAMP}\\.bin$`),
    );
    await expectBytes(files[0]!.storageKey, changed);
  });

  it("refuses a choice made on an older check than the saved one", async () => {
    const drive = await createDrive();
    const stopped = await stopFolderMove(drive, async ({ source, target }) => {
      await rename(storagePath(source), storagePath(target));
      await writeFile(storagePath(`${target}/child.bin`), "new place");
      await writeAt(`${source}/child.bin`, Buffer.from("old place"));
    });
    const looked = await refreshStorageReviewInspection({
      mutationId: stopped.mutationId,
      filesRoot: storageRoot(),
    });
    await writeFile(
      storagePath(`${stopped.source}/child.bin`),
      "old place, edited again",
    );
    // Someone else's page, or the worker, saves a newer check meanwhile.
    await refreshStorageReviewInspection({
      mutationId: stopped.mutationId,
      filesRoot: storageRoot(),
    });

    await expect(
      applyStorageReviewChoice({
        mutationId: stopped.mutationId,
        choice: "finish",
        seen: looked?.seen ?? null,
        filesRoot: storageRoot(),
        byUserId: drive.user.id,
      }),
    ).resolves.toMatchObject({ outcome: "changed" });
    expect(await statusOf(stopped.mutationId)).toBe("recovery_required");
  });

  it("does not take two hard links for one rename that stopped", async () => {
    const drive = await createDrive();
    const stopped = await stopFileMove(drive, async ({ source, target }) => {
      await link(storagePath(source), storagePath(target));
    });

    const inspection = await refreshStorageReviewInspection({
      mutationId: stopped.mutationId,
      filesRoot: storageRoot(),
    });

    expect(inspection?.group).not.toBe("clear");
    expect(inspection?.auto).not.toBe("retry");
  });

  it("keeps the old one of two identical copies as a recovered copy", async () => {
    const drive = await createDrive();
    const stopped = await stopFileMove(drive, async ({ source, target }) => {
      await writeAt(target, await readFile(storagePath(source)));
    });

    await autoFix();

    expect(await statusOf(stopped.mutationId)).toBe("succeeded");
    await expectMissing(stopped.source);
    await expectBytes(stopped.target, stopped.bytes);
    const { files } = await recoveredCopiesIn(drive.source.id);
    expect(files).toHaveLength(1);
    await expectBytes(files[0]!.storageKey, stopped.bytes);
  });

  it("offers no Keep for a folder where the file was", async () => {
    const drive = await createDrive();
    const stopped = await stopFileMove(drive, async ({ source, target }) => {
      await rm(storagePath(source));
      await mkdir(storagePath(target));
    });

    const inspection = await refreshStorageReviewInspection({
      mutationId: stopped.mutationId,
      filesRoot: storageRoot(),
    });

    expect(inspection?.group).toBe("changed");
    expect(inspection?.choices.map((choice) => choice.id)).toEqual(["retry"]);
  });

  it("offers no Finish onto a folder where the file was going", async () => {
    const drive = await createDrive();
    const stopped = await stopFileMove(drive, async ({ source, target }) => {
      await writeFile(storagePath(source), "edited in the old place");
      await mkdir(storagePath(target));
    });

    const inspection = await refreshStorageReviewInspection({
      mutationId: stopped.mutationId,
      filesRoot: storageRoot(),
    });

    expect(inspection?.group).toBe("two_copies");
    expect(inspection?.choices.map((choice) => choice.id)).toEqual([
      "undo",
      "retry",
    ]);
  });

  it("refuses a choice when only something deep inside a folder changed", async () => {
    const drive = await createDrive();
    const stopped = await stopFolderMove(drive, async ({ source, target }) => {
      await rename(storagePath(source), storagePath(target));
      await mkdir(storagePath(`${target}/Inner`));
    });
    const looked = await refreshStorageReviewInspection({
      mutationId: stopped.mutationId,
      filesRoot: storageRoot(),
    });
    await mkdir(storagePath(`${stopped.target}/Inner/Empty`));

    await expect(
      applyStorageReviewChoice({
        mutationId: stopped.mutationId,
        choice: "keep",
        seen: looked?.seen ?? null,
        filesRoot: storageRoot(),
        byUserId: drive.user.id,
      }),
    ).resolves.toMatchObject({ outcome: "changed" });
    expect(await statusOf(stopped.mutationId)).toBe("recovery_required");
  });

  it("still ends an Undo as aborted after it stopped and was checked again", async () => {
    const drive = await createDrive();
    const edited = Buffer.from("edited after the move");
    const stopped = await stopFileMove(drive, async ({ source, target }) => {
      await rename(storagePath(source), storagePath(target));
      await writeFile(storagePath(target), edited);
    });
    const looked = await refreshStorageReviewInspection({
      mutationId: stopped.mutationId,
      filesRoot: storageRoot(),
    });
    await expect(
      applyStorageReviewChoice({
        mutationId: stopped.mutationId,
        choice: "undo",
        seen: looked?.seen ?? null,
        filesRoot: storageRoot(),
        byUserId: drive.user.id,
      }),
    ).resolves.toMatchObject({ outcome: "resumed" });
    await writeAt(stopped.source, Buffer.from("in the way of the undo"));
    await executeReviewedStorageMutation({
      mutationId: stopped.mutationId,
      filesRoot: storageRoot(),
      leaseOwner: `test:${randomUUID()}`,
    }).catch(() => null);
    expect(await statusOf(stopped.mutationId)).toBe("recovery_required");
    await rm(storagePath(stopped.source));

    await choose(stopped.mutationId, "retry", drive.user.id);

    expect(await statusOf(stopped.mutationId)).toBe("aborted");
    await expectBytes(stopped.source, edited);
  });

  it("never runs a step again that an interrupted Undo already reversed", async () => {
    const drive = await createDrive();
    const names = ["a.bin", "b.bin", "c.bin"];
    const files = await Promise.all(
      names.map(async (name) => {
        const bytes = Buffer.from(`${name}-${randomUUID()}`);
        const source = drive.key(`Source/${name}`);
        await writeAt(source, bytes);
        const file = await db
          .insertInto("File")
          .values({
            ownerUserId: drive.user.id,
            folderId: drive.source.id,
            originalName: name,
            storageKey: source,
            mimeType: "application/octet-stream",
            sizeBytes: BigInt(bytes.length),
            contentChecksum: checksumOf(bytes),
          })
          .returningAll()
          .executeTakeFirstOrThrow();
        return {
          file,
          bytes,
          source,
          target: drive.key(`Destination/${name}`),
        };
      }),
    );
    const intentJson = intent(
      files.map(({ file, target }) => ({
        action: "update" as const,
        entityType: "file" as const,
        entityId: file.id,
        preRevision: 0,
        data: { folderId: drive.destination.id, storageKey: target },
      })),
    );
    const { mutation } = await prepareStorageMutation({
      kind: "file_move",
      ownerUserId: drive.user.id,
      idempotencyKey: randomUUID(),
      requestHash: randomUUID(),
      intentJson: intentJson as unknown as JsonValue,
      steps: files.map(({ bytes, source, target }) => ({
        action: "rename" as const,
        sourceKey: source,
        targetKey: target,
        expectedNodeType: "file" as const,
        expectedSizeBytes: BigInt(bytes.length),
        expectedChecksum: checksumOf(bytes),
      })),
      entities: files.map(({ file, source, target }) => ({
        entityType: "file" as const,
        entityId: file.id,
        preRevision: 0,
        postRevision: 1,
        beforeJson: { folderId: drive.source.id, storageKey: source },
        afterJson: { folderId: drive.destination.id, storageKey: target },
      })),
    });
    const [a, b, c] = files as [
      (typeof files)[0],
      (typeof files)[0],
      (typeof files)[0],
    ];
    const edited = Buffer.from("c, edited after the move");
    // All three land, then c changes, so the move stops on c.
    for (const file of files) {
      await rename(storagePath(file.source), storagePath(file.target));
    }
    await writeFile(storagePath(c.target), edited);
    await expect(run(mutation.id, intentJson)).rejects.toMatchObject(stop);
    const looked = await refreshStorageReviewInspection({
      mutationId: mutation.id,
      filesRoot: storageRoot(),
    });
    await expect(
      applyStorageReviewChoice({
        mutationId: mutation.id,
        choice: "undo",
        seen: looked?.seen ?? null,
        filesRoot: storageRoot(),
        byUserId: drive.user.id,
      }),
    ).resolves.toMatchObject({ outcome: "resumed" });
    // c and b go back, then something in a's old place stops the Undo.
    await writeAt(a.source, Buffer.from("in the way of the undo"));
    await executeReviewedStorageMutation({
      mutationId: mutation.id,
      filesRoot: storageRoot(),
      leaseOwner: `test:${randomUUID()}`,
    }).catch(() => null);
    expect(await statusOf(mutation.id)).toBe("recovery_required");
    await expectBytes(b.source, b.bytes);
    await rm(storagePath(a.source));

    await choose(mutation.id, "retry", drive.user.id);

    expect(await statusOf(mutation.id)).toBe("aborted");
    for (const file of [a, b]) {
      await expectBytes(file.source, file.bytes);
      await expectMissing(file.target);
    }
    await expectBytes(c.source, edited);
  });

  it("never lets a preview publish finish without its file", async () => {
    const drive = await createDrive();
    const bytes = Buffer.from("preview");
    const mutationId = randomUUID();
    const tmpKey = `tmp/derivatives/${mutationId}.webp`;
    const storageKey = `derivatives/${drive.user.storageId}/thumb.webp`;
    await writeAt(tmpKey, bytes);
    const intentJson = intent([]);
    await prepareStorageMutation({
      id: mutationId,
      kind: "derivative_publish",
      ownerUserId: drive.user.id,
      idempotencyKey: randomUUID(),
      requestHash: randomUUID(),
      intentJson: intentJson as unknown as JsonValue,
      steps: [
        {
          action: "rename",
          sourceKey: tmpKey,
          targetKey: storageKey,
          expectedNodeType: "file",
          expectedSizeBytes: BigInt(bytes.length),
          expectedChecksum: checksumOf(bytes),
        },
      ],
      entities: [],
    });
    await rm(storagePath(tmpKey));
    await expect(run(mutationId, intentJson)).rejects.toMatchObject(stop);

    await refreshStorageReviewInspection({
      mutationId,
      filesRoot: storageRoot(),
    });
    const review = await readStorageReview(mutationId);
    expect(review?.review.inspection?.group).toBe("no_copy");
    expect(review?.review.inspection?.choices.map((c) => c.id)).toEqual([
      "retry",
    ]);

    await autoFix();
    expect(await statusOf(mutationId)).toBe("recovery_required");
  });
});

describe("review steps", () => {
  const runSteps = async (
    drive: Drive,
    steps: Parameters<typeof prepareStorageMutation>[0]["steps"],
  ) => {
    const intentJson = intent([]);
    const { mutation } = await prepareStorageMutation({
      kind: "storage_review_keep",
      ownerUserId: drive.user.id,
      idempotencyKey: randomUUID(),
      requestHash: randomUUID(),
      intentJson: intentJson as unknown as JsonValue,
      steps,
    });
    return run(mutation.id, intentJson);
  };

  const setAside = async (drive: Drive, bytes: Buffer) => {
    const source = drive.key("Source/left.bin");
    const target = drive.key("Source/left (recovered).bin");
    await writeAt(source, bytes);
    return {
      source,
      target,
      run: () =>
        runSteps(drive, [
          {
            action: "set_aside",
            sourceKey: source,
            targetKey: target,
            expectedNodeType: "file",
            expectedSizeBytes: BigInt(bytes.length),
            expectedChecksum: checksumOf(bytes),
          },
        ]),
    };
  };

  it("never replaces a file that appeared at the new name", async () => {
    const drive = await createDrive();
    const bytes = Buffer.from("left behind");
    const other = Buffer.from("appeared at the same name");
    const step = await setAside(drive, bytes);
    await writeAt(step.target, other);

    await expect(step.run()).rejects.toMatchObject(stop);

    await expectBytes(step.source, bytes);
    await expectBytes(step.target, other);
  });

  it("never takes a separate file with the same bytes for its own link", async () => {
    const drive = await createDrive();
    const bytes = Buffer.from("left behind");
    const step = await setAside(drive, bytes);
    await writeAt(step.target, bytes);

    await expect(step.run()).rejects.toMatchObject(stop);

    await expectBytes(step.source, bytes);
    await expectBytes(step.target, bytes);
  });

  it("finishes moving a file aside after a crash between link and unlink", async () => {
    const drive = await createDrive();
    const bytes = Buffer.from("left behind");
    const step = await setAside(drive, bytes);
    await link(storagePath(step.source), storagePath(step.target));

    await step.run();

    await expect(
      db
        .selectFrom("StorageMutation")
        .select("status")
        .executeTakeFirstOrThrow(),
    ).resolves.toEqual({ status: "succeeded" });
    await expectMissing(step.source);
    await expectBytes(step.target, bytes);
  });

  it("borrows locks only from the same stop of a change", async () => {
    const drive = await createDrive();
    const stopped = await stopFileMove(drive, async ({ target }) => {
      await writeAt(target, Buffer.from("in the way"));
    });
    const { recoveryRequiredAt } = await db
      .selectFrom("StorageMutation")
      .selectAll()
      .where("id", "=", stopped.mutationId)
      .executeTakeFirstOrThrow();
    const borrow = () =>
      prepareStorageMutation({
        kind: "storage_review_keep",
        ownerUserId: drive.user.id,
        idempotencyKey: randomUUID(),
        requestHash: randomUUID(),
        intentJson: intent([]) as unknown as JsonValue,
        steps: [
          {
            action: "set_aside",
            sourceKey: stopped.target,
            targetKey: drive.key("Destination/move (recovered).bin"),
            expectedNodeType: "file",
          },
        ],
        sharedWithMutationId: stopped.mutationId,
        sharedWithStoppedAt: recoveryRequiredAt,
      });

    await db
      .updateTable("StorageMutation")
      .set({ status: "retrying" })
      .where("id", "=", stopped.mutationId)
      .returning("id")
      .executeTakeFirstOrThrow();
    await expect(borrow()).rejects.toMatchObject({
      code: "STORAGE_MUTATION_IN_PROGRESS",
    });
    // It resumed and stopped again: a plan made for the first stop is stale.
    await db
      .updateTable("StorageMutation")
      .set({
        status: "recovery_required",
        recoveryRequiredAt: new Date(recoveryRequiredAt!.getTime() + 1_000),
      })
      .where("id", "=", stopped.mutationId)
      .returning("id")
      .executeTakeFirstOrThrow();
    await expect(borrow()).rejects.toMatchObject({
      code: "STORAGE_MUTATION_IN_PROGRESS",
    });
  });

  it("stops removing empty folders when one holds a file", async () => {
    const drive = await createDrive();
    const root = drive.key("Source/Leftover");
    const bytes = Buffer.from("not empty after all");
    await mkdir(storagePath(`${root}/a/b`), { recursive: true });
    await writeAt(`${root}/c/kept.txt`, bytes);

    await expect(
      runSteps(drive, [{ action: "remove_empty_tree", targetKey: root }]),
    ).rejects.toMatchObject(stop);

    await expectBytes(`${root}/c/kept.txt`, bytes);
  });

  it("goes on with a move of several items once its stopped item is fixed", async () => {
    const drive = await createDrive();
    const child = await stopFileMove(drive, async ({ target }) => {
      await writeAt(target, Buffer.from("in the way"));
    });
    const parent = await db
      .insertInto("StorageMutation")
      .values({
        kind: "batch_move",
        status: "recovery_required",
        ownerUserId: drive.user.id,
        intentJson: toJson({ version: 1, metadataOperations: [] }),
        lastError: "An item stopped.",
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    await db
      .updateTable("StorageMutation")
      .set({ parentId: parent.id })
      .where("id", "=", child.mutationId)
      .returning("id")
      .executeTakeFirstOrThrow();

    expect(
      await refreshStorageReviewInspection({
        mutationId: parent.id,
        filesRoot: storageRoot(),
      }),
    ).toMatchObject({ group: "waiting", waitingFor: child.mutationId });

    await choose(child.mutationId, "finish", drive.user.id);

    expect(await statusOf(child.mutationId)).toBe("succeeded");
    expect(
      await db
        .selectFrom("StorageMutation")
        .selectAll()
        .where("id", "=", parent.id)
        .executeTakeFirstOrThrow(),
    ).toMatchObject({ status: "retrying", lastError: null });
  });

  it("finishes a permanent delete whose file is already gone", async () => {
    const drive = await createDrive();
    const bytes = Buffer.from("gone");
    const sourceKey = `.trash/${drive.user.storageId}/files/gone.bin`;
    const file = await db
      .insertInto("File")
      .values({
        ownerUserId: drive.user.id,
        folderId: drive.root.id,
        originalName: "gone.bin",
        storageKey: sourceKey,
        mimeType: "application/octet-stream",
        sizeBytes: BigInt(bytes.length),
        contentChecksum: checksumOf(bytes),
        deletedAt: new Date(),
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    const intentJson = intent([
      {
        action: "delete",
        entityType: "file",
        entityId: file.id,
        preRevision: 0,
      },
    ]);
    const mutationId = randomUUID();
    const quarantineKey = `tmp/quarantine/${mutationId}/blob`;
    await mkdir(storagePath("tmp/quarantine"), { recursive: true });
    const expected = {
      expectedNodeType: "file" as const,
      expectedSizeBytes: BigInt(bytes.length),
      expectedChecksum: checksumOf(bytes),
    };
    await prepareStorageMutation({
      id: mutationId,
      kind: "file_purge",
      ownerUserId: drive.user.id,
      idempotencyKey: randomUUID(),
      requestHash: randomUUID(),
      intentJson: intentJson as unknown as JsonValue,
      steps: [
        { action: "rename", sourceKey, targetKey: quarantineKey, ...expected },
        { action: "delete_file", targetKey: quarantineKey, ...expected },
      ],
      entities: [],
    });
    await expect(run(mutationId, intentJson)).rejects.toMatchObject(stop);

    await choose(mutationId, "finish", drive.user.id);

    expect(await statusOf(mutationId)).toBe("succeeded");
    expect(
      await db
        .selectFrom("File")
        .selectAll()
        .where("id", "=", file.id)
        .executeTakeFirst(),
    ).toBeUndefined();
  });

  it("does a step again when the disk lost it", async () => {
    const drive = await createDrive();
    const files = await Promise.all(
      ["a.bin", "b.bin"].map(async (name) => {
        const bytes = Buffer.from(`${name}-${randomUUID()}`);
        const source = drive.key(`Source/${name}`);
        await writeAt(source, bytes);
        const file = await db
          .insertInto("File")
          .values({
            ownerUserId: drive.user.id,
            folderId: drive.source.id,
            originalName: name,
            storageKey: source,
            mimeType: "application/octet-stream",
            sizeBytes: BigInt(bytes.length),
            contentChecksum: checksumOf(bytes),
          })
          .returningAll()
          .executeTakeFirstOrThrow();
        return {
          file,
          bytes,
          source,
          target: drive.key(`Destination/${name}`),
        };
      }),
    );
    const [a, b] = files as [(typeof files)[0], (typeof files)[0]];
    const intentJson = intent(
      files.map(({ file, target }) => ({
        action: "update" as const,
        entityType: "file" as const,
        entityId: file.id,
        preRevision: 0,
        data: { folderId: drive.destination.id, storageKey: target },
      })),
    );
    const { mutation } = await prepareStorageMutation({
      kind: "file_move",
      ownerUserId: drive.user.id,
      idempotencyKey: randomUUID(),
      requestHash: randomUUID(),
      intentJson: intentJson as unknown as JsonValue,
      steps: files.map(({ bytes, source, target }) => ({
        action: "rename" as const,
        sourceKey: source,
        targetKey: target,
        expectedNodeType: "file" as const,
        expectedSizeBytes: BigInt(bytes.length),
        expectedChecksum: checksumOf(bytes),
      })),
      entities: [],
    });
    await writeAt(b.target, Buffer.from("in the way"));
    await expect(run(mutation.id, intentJson)).rejects.toMatchObject(stop);
    await expect
      .poll(async () => (await getStorageChangeView(mutation.id))?.inspection)
      .toBeTruthy();
    expect(await getStorageChangeView(mutation.id)).toMatchObject({
      status: "recovery_required",
      ownerName: drive.user.email,
    });
    await rename(storagePath(a.target), storagePath(a.source));
    await choose(mutation.id, "retry", drive.user.id).catch(() => null);
    await expectBytes(a.target, a.bytes);
    await choose(mutation.id, "finish", drive.user.id);

    expect(await statusOf(mutation.id)).toBe("succeeded");
    for (const file of [a, b]) {
      await expectBytes(file.target, file.bytes);
      await expectMissing(file.source);
    }
  });
});
