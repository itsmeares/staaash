import { mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";

import {
  findBlockingStorageMutationForEntity,
  listBlockingStorageMutationsForEntities,
  retryStorageMutationNow,
} from "@staaash/db/storage-mutations";
import { beforeEach, expect, it } from "vite-plus/test";

import {
  finalizeStorageProtocol,
  initializeStorageProtocol,
  isStorageProtocolReady,
  recoverUnjournaledUserStorageProvisioning,
} from "../../worker/src/storage-protocol-cutover.js";
import { getWorkerStoragePaths } from "../../worker/src/storage-maintenance.js";
import {
  createFolder,
  createInstance,
  createOwner,
  createStoredFile,
  insert,
  row,
  rows,
  sql,
} from "./plain-sql.test-helper";
import { getStoragePath } from "./storage";

// A drive from before storage changes were journaled, on its first start.

const storagePaths = getWorkerStoragePaths();
const DELETED = "2025-03-04T05:06:07.089";

const writeStored = async (storageKey: string) => {
  await mkdir(path.dirname(getStoragePath(storageKey)), { recursive: true });
  await writeFile(getStoragePath(storageKey), "old bytes");
};

const version = async () =>
  (await row("Instance", "singleton"))!.storageProtocolVersion;

beforeEach(async () => {
  await sql(`DO $$ BEGIN EXECUTE (
    SELECT 'TRUNCATE ' || string_agg(oid::regclass::text, ', ')
      FROM pg_class
     WHERE relkind = 'r' AND relnamespace = 'public'::regnamespace
       AND relname <> '_prisma_migrations'); END $$`);
  // A leftover file would stop the next move to the current layout.
  for (const name of ["files", ".trash", "tmp"])
    await rm(getStoragePath(name), { recursive: true, force: true });
});

it("waits while the drive is not set up yet", async () => {
  await initializeStorageProtocol({ storagePaths });
  await finalizeStorageProtocol({ storagePaths });
  expect(await isStorageProtocolReady()).toBe(false);
});

it("gives old trash its entries and finishes once nothing is running", async () => {
  await createInstance(1);
  const owner = await createOwner();
  const deleted = { deletedAt: `${DELETED}Z` };
  const folder = await createFolder(owner, owner.rootId, "Old");
  const inner = await createFolder(owner, folder.id, "Inner");
  const live = await createFolder(owner, owner.rootId, "Live");
  await sql(`UPDATE "Folder" SET "deletedAt" = $1 WHERE id = ANY ($2)`, [
    DELETED,
    [folder.id, inner.id],
  ]);
  const deep = await createStoredFile(owner, inner.id, "deep.txt", deleted);
  const loose = await createStoredFile(owner, live.id, "loose.txt", deleted);
  const kept = await createStoredFile(owner, live.id, "kept.txt");

  await initializeStorageProtocol({ storagePaths });
  await initializeStorageProtocol({ storagePaths });

  const entries = await rows("TrashEntry", `true ORDER BY "rootKind" DESC`);
  expect(entries).toMatchObject([
    {
      rootKind: "folder",
      rootEntityId: folder.id,
      ownerUserId: owner.id,
      storageRootKey: `.trash/${owner.id}/Old`,
      layoutVersion: "legacy",
      locked: false,
      deletedAt: expect.stringContaining(DELETED),
    },
    {
      rootKind: "file",
      rootEntityId: loose.id,
      storageRootKey: loose.storageKey,
      layoutVersion: "legacy",
    },
  ]);
  const [folderEntry, fileEntry] = entries.map((entry) => entry.id);
  expect(await row("Folder", folder.id)).toMatchObject({
    trashEntryId: folderEntry,
  });
  expect(await row("Folder", inner.id)).toMatchObject({
    trashEntryId: folderEntry,
  });
  expect(await row("File", deep.id)).toMatchObject({
    trashEntryId: folderEntry,
  });
  expect(await row("File", loose.id)).toMatchObject({
    trashEntryId: fileEntry,
  });
  expect(await row("File", kept.id)).toMatchObject({ trashEntryId: null });
  expect(await row("Folder", live.id)).toMatchObject({ trashEntryId: null });

  const { id: running } = await insert("StorageMutation", {
    kind: "file_move",
    status: "retrying",
    ownerUserId: owner.id,
    intentJson: {},
  });
  await finalizeStorageProtocol({ storagePaths });
  expect(await version()).toBe(1);

  await sql(`UPDATE "StorageMutation" SET status = 'succeeded' WHERE id = $1`, [
    running,
  ]);
  // Bytes a crash left behind, in the folder of a known owner.
  await writeStored(`files/${owner.id}/a.txt.backup-1`);
  await finalizeStorageProtocol({ storagePaths });
  expect(await version()).toBe(2);
  expect(await isStorageProtocolReady()).toBe(true);
  expect(
    await rows("StorageMutation", "kind = 'legacy_recovery'"),
  ).toMatchObject([{ status: "recovery_required", ownerUserId: owner.id }]);
  expect(await rows("StorageMutationStep")).toMatchObject([
    { targetKey: `files/${owner.id}/a.txt.backup-1`, action: "delete_file" },
  ]);

  // The stopped change blocks everything this owner has, of every kind.
  const archive = await insert("ZipArchive", {
    userId: owner.id,
    contentKey: "zip",
    idsJson: {},
    status: "queued",
    expiresAt: new Date(),
  });
  const derivative = await insert("MediaDerivative", {
    fileId: kept.id,
    kind: "thumbnail",
    profile: "thumb-480",
    status: "queued",
  });
  const session = await insert("UploadSession", {
    ownerUserId: owner.id,
    originalName: "big.bin",
    mimeType: "text/plain",
    totalSizeBytes: 1,
    tmpPath: "/tmp/none",
    conflictStrategy: "fail",
    status: "receiving",
    expiresAt: new Date(),
  });
  const fileVersion = await insert("FileVersion", {
    fileId: kept.id,
    ownerUserId: owner.id,
    storageKey: "versions/one",
    mimeType: "text/plain",
    sizeBytes: 1,
    contentChecksum: "00",
    savedAt: new Date(),
  });
  const items = {
    file: kept.id,
    folder: live.id,
    archive: archive.id,
    derivative: derivative.id,
    upload_session: session.id,
    trash_entry: String(fileEntry),
    version: fileVersion.id,
  };
  const blocking = { kind: "legacy_recovery", status: "recovery_required" };
  for (const [entityType, id] of Object.entries(items)) {
    expect(
      await listBlockingStorageMutationsForEntities({
        entityType,
        entityIds: [id, "missing"],
      }),
    ).toMatchObject([{ entityId: id, mutation: blocking }]);
    if (entityType !== "version")
      expect(
        await findBlockingStorageMutationForEntity({
          entityType,
          entityId: id,
        }),
      ).toMatchObject({ mutation: blocking });
    expect(
      await findBlockingStorageMutationForEntity({
        entityType,
        entityId: "missing",
      }),
    ).toBeNull();
  }
  const other = await createOwner();
  expect(
    await listBlockingStorageMutationsForEntities({
      entityType: "folder",
      entityIds: [other.rootId],
    }),
  ).toEqual([]);
});

it("stays on the old version while bytes without an owner are around", async () => {
  await createInstance(1);
  await createOwner();
  await writeStored("tmp/incoming/who-knows.bin");
  await initializeStorageProtocol({ storagePaths });
  await finalizeStorageProtocol({ storagePaths });
  expect(await version()).toBe(1);
  expect(
    await rows("StorageMutationResource", `"releasedAt" IS NULL`),
  ).toMatchObject([{ resourceKey: "storage:global-recovery" }]);
  // Nobody can write until the owner looks at it.
  const other = await createOwner();
  expect(
    await findBlockingStorageMutationForEntity({
      entityType: "folder",
      entityId: other.rootId,
    }),
  ).toMatchObject({ mutation: { status: "recovery_required" } });
});

it("makes the folders of an account that never got them", async () => {
  await createInstance();
  const owner = await createOwner();
  expect(
    await recoverUnjournaledUserStorageProvisioning({ storagePaths }),
  ).toBe(1);
  expect(
    await recoverUnjournaledUserStorageProvisioning({ storagePaths }),
  ).toBe(0);
  expect(await rows("StorageMutation")).toMatchObject([
    {
      kind: "folder_create",
      status: "succeeded",
      ownerUserId: owner.id,
      idempotencyKey: `user-storage-provision:${owner.id}`,
    },
  ]);
});

it("tries a waiting change again at once, but never a running one", async () => {
  const owner = await createOwner();
  const change = (values: Record<string, unknown>) =>
    insert("StorageMutation", {
      kind: "file_move",
      ownerUserId: owner.id,
      intentJson: {},
      lastError: "Disk was busy.",
      nextAttemptAt: "2100-01-01T00:00:00Z",
      ...values,
    });
  const waiting = await change({ status: "retrying" });
  const running = await change({ status: "retrying", leaseOwner: "worker" });
  const stopped = await change({ status: "recovery_required" });
  expect(await retryStorageMutationNow(waiting.id)).toBe(true);
  expect(await retryStorageMutationNow(running.id)).toBe(false);
  expect(await retryStorageMutationNow(stopped.id)).toBe(false);
  const { lastError, nextAttemptAt } = (await row(
    "StorageMutation",
    waiting.id,
  ))!;
  expect(lastError).toBeNull();
  expect(String(nextAttemptAt)).not.toContain("2100");
  expect(await row("StorageMutation", running.id)).toMatchObject({
    lastError: "Disk was busy.",
  });
});
