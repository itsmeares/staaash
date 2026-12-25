import { rm } from "node:fs/promises";

import {
  findBlockingStorageMutationForEntity,
  listBlockingStorageMutationsForEntities,
  retryStorageMutationNow,
} from "@staaash/db/storage-mutations";
import { beforeEach, expect, it } from "vite-plus/test";

import { recoverUnjournaledUserStorageProvisioning } from "../../worker/src/user-storage-provisioning.js";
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

it("blocks everything an owner has while a change of the whole account is stopped", async () => {
  await createInstance();
  const owner = await createOwner();
  const live = await createFolder(owner, owner.rootId, "Live");
  const kept = await createStoredFile(owner, live.id, "kept.txt");
  const trashed = await insert("TrashEntry", {
    ownerUserId: owner.id,
    rootKind: "file",
    rootEntityId: kept.id,
    deletedAt: new Date(),
    layoutVersion: "isolated",
  });
  const stopped = await insert("StorageMutation", {
    kind: "legacy_recovery",
    status: "recovery_required",
    ownerUserId: owner.id,
    intentJson: {},
  });
  await insert("StorageMutationResource", {
    mutationId: stopped.id,
    resourceKey: `owner:${owner.id}`,
    fenceToken: 1,
  });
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
    trash_entry: trashed.id,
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

it("makes the folders of an account that never got them", async () => {
  await createInstance();
  const owner = await createOwner();
  expect(
    await recoverUnjournaledUserStorageProvisioning({
      storagePaths: getWorkerStoragePaths(),
    }),
  ).toBe(1);
  expect(
    await recoverUnjournaledUserStorageProvisioning({
      storagePaths: getWorkerStoragePaths(),
    }),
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
