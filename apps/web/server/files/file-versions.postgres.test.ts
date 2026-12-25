import { createHash, randomUUID } from "node:crypto";
import { access, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";

import { getDb } from "@staaash/db/client";
import { MAX_FILE_VERSIONS_PER_FILE } from "@staaash/db/file-versions";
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
import { countRows } from "../count-rows.test-helper";

const db = getDb();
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

const createOwner = async (storageLimitBytes: bigint | null = null) => {
  const id = randomUUID();
  await db
    .insertInto("User")
    .values({
      id,
      email: `${id}@versions.test`,
      storageId: id,
      passwordHash: "test-only",
      storageLimitBytes,
    })
    .execute();
  const root = await db
    .insertInto("Folder")
    .values({ ownerUserId: id, name: "Files", isFilesRoot: true })
    .returningAll()
    .executeTakeFirstOrThrow();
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
  return db
    .insertInto("File")
    .values({
      ownerUserId,
      folderId,
      originalName: name,
      storageKey,
      mimeType: "text/plain",
      sizeBytes: bytes.length,
      contentChecksum: createHash("sha256").update(bytes).digest("hex"),
    })
    .returningAll()
    .executeTakeFirstOrThrow();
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
  (
    await db
      .selectFrom("User")
      .selectAll()
      .where("id", "=", id)
      .executeTakeFirstOrThrow()
  ).committedStorageBytes;

const exists = (storageKey: string) =>
  access(getStoragePath(storageKey)).then(
    () => true,
    () => false,
  );

it("keeps the replaced bytes as a version that counts toward storage", async () => {
  const owner = await createOwner();
  const file = await placeFile(owner.id, owner.root.id, "notes.txt", "one");

  await replace(owner, "notes.txt", "second");

  const versions = await db
    .selectFrom("FileVersion")
    .selectAll()
    .where("fileId", "=", file.id)
    .execute();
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
  expect(
    await countRows(db.selectFrom("FileVersion").where("fileId", "=", file.id)),
  ).toBe(0);
});

it("restores a version and keeps the current content as a version", async () => {
  const owner = await createOwner();
  const file = await placeFile(owner.id, owner.root.id, "plan.txt", "draft");
  await replace(owner, "plan.txt", "final!");
  const [old] = await db
    .selectFrom("FileVersion")
    .selectAll()
    .where("fileId", "=", file.id)
    .execute();
  const usage = await usageOf(owner.id);
  const cursor = await currentStorageChangeCursor(getDb());
  const current = await db
    .selectFrom("File")
    .selectAll()
    .where("id", "=", file.id)
    .executeTakeFirstOrThrow();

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
    db
      .selectFrom("FileVersion")
      .selectAll()
      .where("id", "=", old!.id)
      .executeTakeFirst(),
  ).resolves.toBeUndefined();
  const [kept] = await db
    .selectFrom("FileVersion")
    .selectAll()
    .where("fileId", "=", file.id)
    .execute();
  expect(kept).toMatchObject({ sizeBytes: 6n });
  expect(await readFile(getStoragePath(kept!.storageKey), "utf8")).toBe(
    "final!",
  );
  expect(await exists(old!.storageKey)).toBe(false);
  expect(await usageOf(owner.id)).toBe(usage);

  const { changes } = await readStorageChanges(getDb(), {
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
  const [version] = await db
    .selectFrom("FileVersion")
    .selectAll()
    .where("fileId", "=", file.id)
    .execute();

  await service.deleteFileVersion({
    ...owner.actor,
    fileId: file.id,
    versionId: version!.id,
  });

  expect(
    await countRows(db.selectFrom("FileVersion").where("fileId", "=", file.id)),
  ).toBe(0);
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
  await db
    .updateTable("File")
    .set({ storageStatus: "missing", storageMissingAt: new Date() })
    .where("id", "=", file.id)
    .returning("id")
    .executeTakeFirstOrThrow();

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

it("puts an older version in place of content that is missing", async () => {
  const owner = await createOwner();
  const file = await placeFile(owner.id, owner.root.id, "lost.txt", "kept");
  await replace(owner, "lost.txt", "gone");
  await rm(getStoragePath(file.storageKey));
  await db
    .updateTable("File")
    .set({ storageStatus: "missing", storageMissingAt: new Date() })
    .where("id", "=", file.id)
    .execute();
  const target = { ...owner.actor, fileId: file.id };
  const [version] = (await service.listFileVersions(target)).versions;

  await expect(
    service.restoreFileVersion({ ...target, versionId: version!.id }),
  ).resolves.toMatchObject({ file: { id: file.id, contentMissing: false } });

  expect(await readFile(getStoragePath(file.storageKey), "utf8")).toBe("kept");
  expect((await service.listFileVersions(target)).versions).toEqual([]);
});

it("refuses a restore when the damaged bytes it keeps do not fit the limit", async () => {
  const owner = await createOwner(10n);
  const file = await placeFile(owner.id, owner.root.id, "a.txt", "sixsix");
  await replace(owner, "a.txt", "four");
  // Damaged bytes are larger than the four the record counts.
  await writeFile(getStoragePath(file.storageKey), "eighteig");
  await db
    .updateTable("File")
    .set({ storageStatus: "missing", storageMissingAt: new Date() })
    .where("id", "=", file.id)
    .execute();
  const target = { ...owner.actor, fileId: file.id };
  const [version] = (await service.listFileVersions(target)).versions;

  await expect(
    service.restoreFileVersion({ ...target, versionId: version!.id }),
  ).rejects.toMatchObject({ code: "USER_STORAGE_QUOTA_EXCEEDED" });

  expect(await readFile(getStoragePath(file.storageKey), "utf8")).toBe(
    "eighteig",
  );
  expect((await service.listFileVersions(target)).versions).toHaveLength(1);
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
  const versions = await db
    .selectFrom("FileVersion")
    .selectAll()
    .where("ownerUserId", "=", owner.id)
    .execute();
  expect(versions).toHaveLength(2);

  await service.trashFile({ ...owner.actor, fileId: direct.id });
  await service.deleteFile({ ...owner.actor, fileId: direct.id });
  await service.trashFile({ ...owner.actor, fileId: emptied.id });
  await startClearTrash(owner.actor, randomUUID());
  await recoverStorageMutations({
    kinds: ["clear_trash"],
    storagePaths: storagePaths(),
  });

  expect(
    await countRows(
      db.selectFrom("FileVersion").where("ownerUserId", "=", owner.id),
    ),
  ).toBe(0);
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
  const [older, newer] = await db
    .selectFrom("FileVersion")
    .selectAll()
    .where("fileId", "=", file.id)
    .orderBy("createdAt")
    .execute();
  await db
    .updateTable("FileVersion")
    .set({ createdAt: new Date(Date.now() - 31 * 24 * 60 * 60 * 1000) })
    .where("id", "=", older!.id)
    .returning("id")
    .executeTakeFirstOrThrow();

  const job = { id: randomUUID(), createdAt: new Date() };
  await handleFileVersionRetention(
    job as Parameters<typeof handleFileVersionRetention>[0],
    storagePaths(),
    { signal: new AbortController().signal },
  );

  const left = await db
    .selectFrom("FileVersion")
    .selectAll()
    .where("fileId", "=", file.id)
    .execute();
  expect(left.map((version) => version.id)).toEqual([newer!.id]);
  expect(await exists(older!.storageKey)).toBe(false);
  expect(await exists(newer!.storageKey)).toBe(true);
  await expect(verifyCommittedStorageUsage()).resolves.toBeUndefined();
});

const runRetention = () =>
  handleFileVersionRetention(
    { id: randomUUID(), createdAt: new Date() } as Parameters<
      typeof handleFileVersionRetention
    >[0],
    storagePaths(),
    { signal: new AbortController().signal },
  );

it("keeps no version when the new content is the same", async () => {
  const owner = await createOwner();
  const file = await placeFile(owner.id, owner.root.id, "same.txt", "same");

  await replace(owner, "same.txt", "same");

  expect(
    await countRows(db.selectFrom("FileVersion").where("fileId", "=", file.id)),
  ).toBe(0);
  expect(await usageOf(owner.id)).toBe(4n);
});

it("refuses to restore a version whose bytes are gone and leaves the file alone", async () => {
  const owner = await createOwner();
  const file = await placeFile(owner.id, owner.root.id, "gone.txt", "old");
  await replace(owner, "gone.txt", "current");
  const [version] = await db
    .selectFrom("FileVersion")
    .selectAll()
    .where("fileId", "=", file.id)
    .execute();
  await rm(getStoragePath(version!.storageKey));

  const listed = await service.listFileVersions({
    ...owner.actor,
    fileId: file.id,
  });
  expect(listed.versions).toEqual([
    expect.objectContaining({ id: version!.id, available: false }),
  ]);
  await expect(
    service.restoreFileVersion({
      ...owner.actor,
      fileId: file.id,
      versionId: version!.id,
      idempotencyKey: `restore-${randomUUID()}`,
    }),
  ).rejects.toMatchObject({ code: "FILE_VERSION_DAMAGED" });
  expect(await readFile(getStoragePath(file.storageKey), "utf8")).toBe(
    "current",
  );
  await expect(
    db
      .selectFrom("File")
      .selectAll()
      .where("id", "=", file.id)
      .executeTakeFirstOrThrow(),
  ).resolves.toMatchObject({ storageStatus: "available" });
});

it("keeps only the newest versions of a file past the cap", async () => {
  const owner = await createOwner();
  const file = await placeFile(owner.id, owner.root.id, "busy.txt", "v0");
  await replace(owner, "busy.txt", "v1");
  const [first] = await db
    .selectFrom("FileVersion")
    .selectAll()
    .where("fileId", "=", file.id)
    .execute();
  // Every copy is newer than the real version and all are inside retention,
  // so only the cap can remove the real one.
  const hourAgo = Date.now() - 60 * 60 * 1000;
  await db
    .updateTable("FileVersion")
    .set({ createdAt: new Date(hourAgo) })
    .where("id", "=", first!.id)
    .returning("id")
    .executeTakeFirstOrThrow();
  // Copies of the real version stand in for a cap's worth of newer edits.
  for (let index = 0; index < MAX_FILE_VERSIONS_PER_FILE; index += 1) {
    const storageKey = `versions/${owner.id}/copy-${index}.txt`;
    await writeFile(getStoragePath(storageKey), "v0");
    const { id: _id, createdAt: _createdAt, ...copy } = first!;
    await db
      .insertInto("FileVersion")
      .values({
        ...copy,
        storageKey,
        createdAt: new Date(hourAgo + (index + 1) * 1000),
      })
      .execute();
  }

  await runRetention();

  const left = await db
    .selectFrom("FileVersion")
    .selectAll()
    .where("fileId", "=", file.id)
    .execute();
  expect(left).toHaveLength(MAX_FILE_VERSIONS_PER_FILE);
  expect(left.map((version) => version.id)).not.toContain(first!.id);
  expect(await exists(first!.storageKey)).toBe(false);
  await expect(verifyCommittedStorageUsage()).resolves.toBeUndefined();
});

it("never lets the cleanup take the content from before the first editor save", async () => {
  const owner = await createOwner();
  const file = await placeFile(owner.id, owner.root.id, "plan.txt", "v0");
  await service.uploadFiles({
    ...owner.actor,
    folderId: owner.root.id,
    idempotencyKey: `edit-${randomUUID()}`,
    items: [
      {
        clientKey: "save",
        originalName: "plan.txt",
        conflictStrategy: "replace",
        ifFileId: file.id,
        ifRevision: file.storageRevision,
        replaceOnly: true,
        editSession: "sitting",
        file: new File(["v1"], "plan.txt"),
      },
    ],
  });
  const [kept] = await db
    .selectFrom("FileVersion")
    .selectAll()
    .where("fileId", "=", file.id)
    .execute();
  expect(kept).toMatchObject({ keptUntilDeleted: true });
  const monthAgo = Date.now() - 60 * 24 * 60 * 60 * 1000;
  await db
    .updateTable("FileVersion")
    .set({ createdAt: new Date(monthAgo) })
    .where("id", "=", kept!.id)
    .returning("id")
    .executeTakeFirstOrThrow();
  // A cap's worth of newer edits, so neither the days nor the cap spare it.
  const hourAgo = Date.now() - 60 * 60 * 1000;
  for (let index = 0; index < MAX_FILE_VERSIONS_PER_FILE; index += 1) {
    const storageKey = `versions/${owner.id}/copy-${index}.txt`;
    await writeFile(getStoragePath(storageKey), "v0");
    const { id: _id, createdAt: _createdAt, ...copy } = kept!;
    await db
      .insertInto("FileVersion")
      .values({
        ...copy,
        storageKey,
        editSessionId: null,
        keptUntilDeleted: false,
        createdAt: new Date(hourAgo + index * 1000),
      })
      .execute();
  }

  await runRetention();

  const left = await db
    .selectFrom("FileVersion")
    .selectAll()
    .where("fileId", "=", file.id)
    .execute();
  expect(left).toHaveLength(MAX_FILE_VERSIONS_PER_FILE + 1);
  expect(await exists(kept!.storageKey)).toBe(true);
  await expect(
    service.listFileVersions({ ...owner.actor, fileId: file.id }),
  ).resolves.toMatchObject({
    versions: expect.arrayContaining([
      expect.objectContaining({ id: kept!.id, keptUntilDeleted: true }),
    ]),
  });
});

it("deletes every older version the person keeps at once", async () => {
  const owner = await createOwner();
  const other = await createOwner();
  await placeFile(owner.id, owner.root.id, "x.txt", "x1");
  await placeFile(owner.id, owner.root.id, "y.txt", "y1");
  await placeFile(other.id, other.root.id, "z.txt", "z1");
  await replace(owner, "x.txt", "x2");
  await replace(owner, "y.txt", "y2");
  await replace(other, "z.txt", "z2");

  await expect(
    service.deleteAllFileVersions({ ...owner.actor, lockedOpen: false }),
  ).resolves.toEqual({ deletedCount: 2 });

  expect(
    await countRows(
      db.selectFrom("FileVersion").where("ownerUserId", "=", owner.id),
    ),
  ).toBe(0);
  expect(
    await countRows(
      db.selectFrom("FileVersion").where("ownerUserId", "=", other.id),
    ),
  ).toBe(1);
  expect(await usageOf(owner.id)).toBe(4n);
});

it("names the items an upload would clash with", async () => {
  const owner = await createOwner();
  const file = await placeFile(owner.id, owner.root.id, "taken.txt", "t");
  const folder = await db
    .insertInto("Folder")
    .values({ ownerUserId: owner.id, parentId: owner.root.id, name: "Photos" })
    .returningAll()
    .executeTakeFirstOrThrow();

  const { taken } = await service.findUploadNameConflicts({
    ...owner.actor,
    folderId: owner.root.id,
    names: ["taken.txt", "Photos", "free.txt"],
  });

  expect(taken).toEqual([
    {
      name: "taken.txt",
      kind: "file",
      id: file.id,
      storageRevision: 0,
      lostContent: null,
    },
    {
      name: "Photos",
      kind: "folder",
      id: folder.id,
      storageRevision: 0,
      lostContent: null,
    },
  ]);
});

it("dates each version by when its content was saved", async () => {
  const owner = await createOwner();
  const file = await placeFile(owner.id, owner.root.id, "dated.txt", "d1");
  await replace(owner, "dated.txt", "d2");
  await replace(owner, "dated.txt", "d3");

  const { versions } = await service.listFileVersions({
    ...owner.actor,
    fileId: file.id,
  });
  const current = await db
    .selectFrom("File")
    .selectAll()
    .where("id", "=", file.id)
    .executeTakeFirstOrThrow();
  expect(new Set(versions.map((v) => v.savedAt.getTime())).size).toBe(2);
  expect(current.updatedAt.getTime()).toBeGreaterThanOrEqual(
    Math.max(...versions.map((v) => v.savedAt.getTime())),
  );
});

it.each(["one", "all"])(
  "deletes %s damaged version as it is now on disk",
  async (which) => {
    const owner = await createOwner();
    const file = await placeFile(owner.id, owner.root.id, "bent.txt", "old");
    await replace(owner, "bent.txt", "current");
    const [version] = await db
      .selectFrom("FileVersion")
      .selectAll()
      .where("fileId", "=", file.id)
      .execute();
    await writeFile(getStoragePath(version!.storageKey), "changed bytes");

    if (which === "all")
      await service.deleteAllFileVersions({
        ...owner.actor,
        lockedOpen: false,
      });
    else
      await service.deleteFileVersion({
        ...owner.actor,
        fileId: file.id,
        versionId: version!.id,
        idempotencyKey: `delete-${randomUUID()}`,
      });

    expect(
      await countRows(
        db.selectFrom("FileVersion").where("fileId", "=", file.id),
      ),
    ).toBe(0);
    expect(await exists(version!.storageKey)).toBe(false);
    expect(
      await countRows(
        db
          .selectFrom("StorageMutation")
          .where("ownerUserId", "=", owner.id)
          .where("status", "=", "recovery_required"),
      ),
    ).toBe(0);
  },
);

it("restores nothing when the file already holds that content", async () => {
  const owner = await createOwner();
  const file = await placeFile(owner.id, owner.root.id, "ab.txt", "A");
  await replace(owner, "ab.txt", "B");
  await replace(owner, "ab.txt", "A");
  const versions = await db
    .selectFrom("FileVersion")
    .selectAll()
    .where("fileId", "=", file.id)
    .orderBy("createdAt")
    .execute();
  const before = await db
    .selectFrom("File")
    .selectAll()
    .where("id", "=", file.id)
    .executeTakeFirstOrThrow();

  const result = await service.restoreFileVersion({
    ...owner.actor,
    fileId: file.id,
    versionId: versions[0]!.id,
    idempotencyKey: `restore-${randomUUID()}`,
  });

  expect(result.file?.storageRevision).toBe(before.storageRevision);
  expect(
    await countRows(db.selectFrom("FileVersion").where("fileId", "=", file.id)),
  ).toBe(versions.length);
});

it("does not call a restore done when the file's bytes drifted on disk", async () => {
  const owner = await createOwner();
  const file = await placeFile(owner.id, owner.root.id, "drift.txt", "A");
  await replace(owner, "drift.txt", "B");
  await replace(owner, "drift.txt", "A");
  const [older] = await db
    .selectFrom("FileVersion")
    .selectAll()
    .where("fileId", "=", file.id)
    .orderBy("createdAt")
    .execute();
  await writeFile(getStoragePath(file.storageKey), "Z");

  await expect(
    service.restoreFileVersion({
      ...owner.actor,
      fileId: file.id,
      versionId: older!.id,
      idempotencyKey: `restore-${randomUUID()}`,
    }),
  ).rejects.toBeTruthy();
  expect(await readFile(getStoragePath(file.storageKey), "utf8")).toBe("Z");
  expect(await readFile(getStoragePath(older!.storageKey), "utf8")).toBe("A");
});
