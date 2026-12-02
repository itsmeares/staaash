import { createHash, randomUUID } from "node:crypto";
import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

import { getPrisma } from "@staaash/db/client";
import { verifyCommittedStorageUsage } from "@staaash/db/reconciliation";
import {
  currentStorageChangeCursor,
  readStorageChanges,
} from "@staaash/db/storage-changes";
import { beforeAll, expect, it } from "vite-plus/test";

import { handleFileVersionRetention } from "../../../worker/src/handlers/file-version-retention.js";
import { recoverStorageMutations } from "../../../worker/src/handlers/storage-mutation-recovery.js";
import { getStoragePath, getStorageRoot } from "../storage";
import { startClearTrash } from "./clear-trash";
import { createFilesService } from "./service";

const db = getPrisma();
const service = createFilesService();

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

beforeAll(async () => {
  await db.instance.upsert({
    where: { id: "singleton" },
    create: {
      id: "singleton",
      name: "Test drive",
      authSecret: "test-only",
      storageProtocolVersion: 2,
    },
    update: { storageProtocolVersion: 2 },
  });
});

const createOwner = async (storageLimitBytes: bigint | null = null) => {
  const id = randomUUID();
  await db.user.create({
    data: {
      id,
      email: `${id}@versions.test`,
      storageId: id,
      passwordHash: "test-only",
      storageLimitBytes,
    },
  });
  const root = await db.folder.create({
    data: { ownerUserId: id, name: "Files", isFilesRoot: true },
  });
  await mkdir(getStoragePath(`files/${id}`), { recursive: true });
  return { id, root, actor: { actorUserId: id, actorRole: "member" as const } };
};

const placeFile = async (
  ownerUserId: string,
  folderId: string,
  name: string,
  content: string,
) => {
  const storageKey = `files/${ownerUserId}/${name}`;
  const bytes = Buffer.from(content);
  await writeFile(getStoragePath(storageKey), bytes);
  return db.file.create({
    data: {
      ownerUserId,
      folderId,
      originalName: name,
      storageKey,
      mimeType: "text/plain",
      sizeBytes: bytes.length,
      contentChecksum: createHash("sha256").update(bytes).digest("hex"),
    },
  });
};

const replace = (
  owner: Awaited<ReturnType<typeof createOwner>>,
  name: string,
  content: string,
) =>
  service.uploadFiles({
    ...owner.actor,
    folderId: owner.root.id,
    idempotencyKey: `upload-${randomUUID()}`,
    items: [
      {
        clientKey: "file",
        originalName: name,
        conflictStrategy: "replace",
        file: new File([content], name),
      },
    ],
  });

const usageOf = async (id: string) =>
  (await db.user.findUniqueOrThrow({ where: { id } })).committedStorageBytes;

const exists = (storageKey: string) =>
  access(getStoragePath(storageKey)).then(
    () => true,
    () => false,
  );

it("keeps the replaced bytes as a version that counts toward storage", async () => {
  const owner = await createOwner();
  const file = await placeFile(owner.id, owner.root.id, "notes.txt", "one");

  await replace(owner, "notes.txt", "second");

  const versions = await db.fileVersion.findMany({
    where: { fileId: file.id },
  });
  expect(versions).toHaveLength(1);
  const [version] = versions;
  expect(version).toMatchObject({
    ownerUserId: owner.id,
    sizeBytes: 3n,
    contentChecksum: file.contentChecksum,
  });
  expect(version!.storageKey).toMatch(
    new RegExp(`^versions/${owner.id}/[0-9a-f-]+\\.txt$`),
  );
  expect(await readFile(getStoragePath(version!.storageKey), "utf8")).toBe(
    "one",
  );
  expect(await readFile(getStoragePath(file.storageKey), "utf8")).toBe(
    "second",
  );
  expect(await usageOf(owner.id)).toBe(3n + 6n);
  await expect(verifyCommittedStorageUsage()).resolves.toBeUndefined();

  const listed = await service.listFileVersions({
    ...owner.actor,
    fileId: file.id,
  });
  expect(listed.retentionDays).toBe(30);
  expect(listed.versions).toEqual([
    expect.objectContaining({ id: version!.id, sizeBytes: 3 }),
  ]);
});

it("refuses a replace when the new bytes do not fit beside the old version", async () => {
  const owner = await createOwner(10n);
  const file = await placeFile(owner.id, owner.root.id, "full.txt", "123456");

  await expect(replace(owner, "full.txt", "abcdef")).rejects.toMatchObject({
    code: "USER_STORAGE_QUOTA_EXCEEDED",
  });
  expect(await readFile(getStoragePath(file.storageKey), "utf8")).toBe(
    "123456",
  );
  await expect(
    db.fileVersion.count({ where: { fileId: file.id } }),
  ).resolves.toBe(0);
});

it("restores a version and keeps the current content as a version", async () => {
  const owner = await createOwner();
  const file = await placeFile(owner.id, owner.root.id, "plan.txt", "draft");
  await replace(owner, "plan.txt", "final!");
  const [old] = await db.fileVersion.findMany({ where: { fileId: file.id } });
  const usage = await usageOf(owner.id);
  const cursor = await currentStorageChangeCursor(db);
  const current = await db.file.findUniqueOrThrow({ where: { id: file.id } });

  await expect(
    service.restoreFileVersion({
      ...owner.actor,
      fileId: file.id,
      versionId: old!.id,
      ifRevision: current.storageRevision + 3,
    }),
  ).rejects.toMatchObject({ code: "REVISION_MISMATCH" });

  const result = await service.restoreFileVersion({
    ...owner.actor,
    fileId: file.id,
    versionId: old!.id,
    ifRevision: current.storageRevision,
    idempotencyKey: `restore-${randomUUID()}`,
  });

  expect(result.file).toMatchObject({ id: file.id, sizeBytes: 5 });
  expect(await readFile(getStoragePath(file.storageKey), "utf8")).toBe("draft");
  await expect(
    db.fileVersion.findUnique({ where: { id: old!.id } }),
  ).resolves.toBeNull();
  const [kept] = await db.fileVersion.findMany({ where: { fileId: file.id } });
  expect(kept).toMatchObject({ sizeBytes: 6n });
  expect(await readFile(getStoragePath(kept!.storageKey), "utf8")).toBe(
    "final!",
  );
  expect(await exists(old!.storageKey)).toBe(false);
  expect(await usageOf(owner.id)).toBe(usage);

  const { changes } = await readStorageChanges(db, {
    ownerUserId: owner.id,
    after: cursor,
    limit: 10,
  });
  expect(changes.map((change) => [change.kind, change.itemId])).toEqual([
    ["updated", file.id],
  ]);
});

it("deletes one version for good and frees its storage", async () => {
  const owner = await createOwner();
  const file = await placeFile(owner.id, owner.root.id, "a.txt", "older");
  await replace(owner, "a.txt", "new");
  const [version] = await db.fileVersion.findMany({
    where: { fileId: file.id },
  });

  await service.deleteFileVersion({
    ...owner.actor,
    fileId: file.id,
    versionId: version!.id,
  });

  await expect(
    db.fileVersion.count({ where: { fileId: file.id } }),
  ).resolves.toBe(0);
  expect(await exists(version!.storageKey)).toBe(false);
  expect(await usageOf(owner.id)).toBe(3n);
  await expect(
    service.deleteFileVersion({
      ...owner.actor,
      fileId: file.id,
      versionId: version!.id,
    }),
  ).rejects.toMatchObject({ code: "FILE_VERSION_NOT_FOUND" });
});

it("still lists and serves versions when the current content is missing", async () => {
  const owner = await createOwner();
  const file = await placeFile(owner.id, owner.root.id, "lost.txt", "kept");
  await replace(owner, "lost.txt", "gone");
  await db.file.update({
    where: { id: file.id },
    data: { storageStatus: "missing", storageMissingAt: new Date() },
  });

  const listed = await service.listFileVersions({
    ...owner.actor,
    fileId: file.id,
  });
  expect(listed.versions).toHaveLength(1);
  const { version } = await service.getFileVersionContent({
    ...owner.actor,
    fileId: file.id,
    versionId: listed.versions[0]!.id,
  });
  expect(await readFile(getStoragePath(version.storageKey), "utf8")).toBe(
    "kept",
  );
});

it("hides versions from another member", async () => {
  const owner = await createOwner();
  const other = await createOwner();
  const file = await placeFile(owner.id, owner.root.id, "mine.txt", "one");
  await replace(owner, "mine.txt", "two");

  await expect(
    service.listFileVersions({ ...other.actor, fileId: file.id }),
  ).rejects.toMatchObject({ code: "FILE_NOT_FOUND" });
});

it("deletes versions with their file, from the web and from the worker", async () => {
  const owner = await createOwner();
  const direct = await placeFile(owner.id, owner.root.id, "d.txt", "d1");
  const emptied = await placeFile(owner.id, owner.root.id, "e.txt", "e1");
  await replace(owner, "d.txt", "d2");
  await replace(owner, "e.txt", "e2");
  const versions = await db.fileVersion.findMany({
    where: { ownerUserId: owner.id },
  });
  expect(versions).toHaveLength(2);

  await service.trashFile({ ...owner.actor, fileId: direct.id });
  await service.deleteFile({ ...owner.actor, fileId: direct.id });
  await service.trashFile({ ...owner.actor, fileId: emptied.id });
  await startClearTrash(owner.actor, randomUUID());
  await recoverStorageMutations({
    kinds: ["clear_trash"],
    storagePaths: storagePaths(),
  });

  await expect(
    db.fileVersion.count({ where: { ownerUserId: owner.id } }),
  ).resolves.toBe(0);
  for (const version of versions) {
    expect(await exists(version.storageKey)).toBe(false);
  }
  expect(await usageOf(owner.id)).toBe(0n);
});

it("removes versions past the retention days and keeps newer ones", async () => {
  const owner = await createOwner();
  const file = await placeFile(owner.id, owner.root.id, "log.txt", "v1");
  await replace(owner, "log.txt", "v2");
  await replace(owner, "log.txt", "v3");
  const [older, newer] = await db.fileVersion.findMany({
    where: { fileId: file.id },
    orderBy: { createdAt: "asc" },
  });
  await db.fileVersion.update({
    where: { id: older!.id },
    data: { createdAt: new Date(Date.now() - 31 * 24 * 60 * 60 * 1000) },
  });

  const job = { id: randomUUID(), createdAt: new Date() };
  await handleFileVersionRetention(
    job as Parameters<typeof handleFileVersionRetention>[0],
    storagePaths(),
    { signal: new AbortController().signal },
  );

  const left = await db.fileVersion.findMany({ where: { fileId: file.id } });
  expect(left.map((version) => version.id)).toEqual([newer!.id]);
  expect(await exists(older!.storageKey)).toBe(false);
  expect(await exists(newer!.storageKey)).toBe(true);
  await expect(verifyCommittedStorageUsage()).resolves.toBeUndefined();
});
