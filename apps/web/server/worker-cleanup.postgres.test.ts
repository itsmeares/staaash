import { access, mkdir, rm, utimes, writeFile } from "node:fs/promises";
import path from "node:path";

import { ensureBackgroundJobScheduled } from "@staaash/db/jobs";
import { storagePathResourceKey } from "@staaash/db/storage-mutations";
import {
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  it,
  vi,
} from "vite-plus/test";

import {
  cleanupUploadSessionLifecycle,
  handleStagingCleanup,
} from "../../worker/src/handlers/staging-cleanup.js";
import { handleTrashRetention } from "../../worker/src/handlers/trash-retention.js";
import { getWorkerStoragePaths } from "../../worker/src/storage-maintenance.js";
import { emptyTrash } from "./files/clear-trash.test-helper";
import { createFilesService } from "./files/service";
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

const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
const ago = (ms: number) => new Date(Date.now() - ms);

const service = createFilesService();
const storagePaths = getWorkerStoragePaths();
let owner: Awaited<ReturnType<typeof createOwner>>;

const isThere = (file: string) =>
  access(file).then(
    () => true,
    () => false,
  );
const areThere = async (files: Record<string, string>) =>
  Object.fromEntries(
    await Promise.all(
      Object.entries(files).map(async ([name, file]) => [
        name,
        await isThere(file),
      ]),
    ),
  );

const newJob = async (kind: "staging.cleanup" | "trash.retention") =>
  (
    await ensureBackgroundJobScheduled({
      kind,
      runAt: new Date(),
      payloadJson: {},
    })
  ).job;

beforeAll(async () => {
  await createInstance();
});

beforeEach(async () => {
  await sql(`DELETE FROM "UploadSession"`);
  await rm(storagePaths.tmpRoot, { recursive: true, force: true });
  await mkdir(storagePaths.tmpRoot, { recursive: true });
  owner = await createOwner();
});

afterEach(async () => {
  await sql(`DELETE FROM "SystemSettings"`);
  await sql(`DELETE FROM "BackgroundJob"`);
});

const temp = async (name: string, age = 3 * HOUR_MS) => {
  const file = path.join(storagePaths.tmpRoot, name);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, "staged bytes");
  await utimes(file, ago(age), ago(age));
  return file;
};

const upload = async (values: Record<string, unknown>) =>
  insert("UploadSession", {
    ownerUserId: owner.id,
    originalName: "a.bin",
    mimeType: "text/plain",
    totalSizeBytes: 12,
    conflictStrategy: "safeRename",
    expiresAt: ago(-DAY_MS),
    ...values,
  });

it("keeps the bytes of running uploads and cleans up the rest", async () => {
  const files = {
    created: await temp("rs-created.upload"),
    receiving: await temp("rs-receiving.upload"),
    ownName: await temp("own-name.upload"),
    expired: await temp("rs-expired.upload"),
    completed: await temp("rs-completed.upload"),
    cancelled: await temp("rs-cancelled.upload"),
    failed: await temp("rs-failed.upload"),
    nobodys: await temp("rs-nobodys.upload"),
    fresh: await temp("fresh.upload", 0),
  };
  await upload({ status: "created", tmpPath: files.created });
  await upload({ status: "receiving", tmpPath: files.receiving });
  await upload({ status: "created", tmpPath: files.ownName });
  const expired = await upload({
    status: "receiving",
    tmpPath: files.expired,
    expiresAt: ago(1),
  });
  await insert("UploadChunk", {
    sessionId: expired.id,
    chunkIndex: 0,
    startByte: 0,
    endByte: 11,
    sizeBytes: 12,
  });
  for (const status of ["completed", "cancelled", "failed"] as const)
    await upload({ status, tmpPath: files[status], terminalAt: new Date() });

  await handleStagingCleanup(await newJob("staging.cleanup"), storagePaths);

  expect(await areThere(files)).toEqual({
    created: true,
    receiving: true,
    ownName: true,
    expired: false,
    completed: false,
    cancelled: false,
    failed: false,
    nobodys: false,
    fresh: true,
  });
  expect(await row("UploadSession", expired.id)).toMatchObject({
    status: "expired",
    cleanupLastError: null,
  });
  expect(await rows("UploadChunk", `"sessionId" = $1`, [expired.id])).toEqual(
    [],
  );
});

it("forgets finished uploads after a day, and only one person's when asked", async () => {
  const other = await createOwner();
  const old = { status: "completed", terminalAt: ago(2 * DAY_MS) };
  const mine = await upload({ ...old, tmpPath: await temp("mine.upload") });
  const theirs = await upload({
    ...old,
    ownerUserId: other.id,
    tmpPath: await temp("theirs.upload"),
  });
  const recent = await upload({
    ...old,
    terminalAt: ago(HOUR_MS),
    tmpPath: await temp("recent.upload"),
  });
  expect(
    await cleanupUploadSessionLifecycle({
      scope: { ownerUserId: owner.id },
      storagePaths,
    }),
  ).toEqual([]);
  expect(await row("UploadSession", mine.id)).toBeNull();
  expect(await row("UploadSession", theirs.id)).toMatchObject({
    stagingReleasedAt: null,
  });
  expect(await row("UploadSession", recent.id)).toMatchObject({
    stagingReleasedAt: expect.any(String),
    cleanupAttemptCount: 1,
  });
});

it.each([
  { table: "UploadSession", what: "running uploads" },
  { table: "SystemSettings", what: "settings" },
])("deletes no temporary file when it cannot read the $what", async (given) => {
  const file = await temp("old.upload", 6 * HOUR_MS);
  const job = await newJob("staging.cleanup");
  const emitEvent = vi.fn();
  const updateProgress = vi.fn();
  await sql(`ALTER TABLE "${given.table}" RENAME TO "Hidden"`);
  try {
    const cleanup = handleStagingCleanup(job, storagePaths, {
      emitEvent,
      updateProgress,
    } as never);
    if (given.table === "UploadSession")
      await expect(cleanup).rejects.toThrow();
    else await cleanup;
  } finally {
    await sql(`ALTER TABLE "Hidden" RENAME TO "${given.table}"`);
  }
  expect(await isThere(file)).toBe(true);
  if (given.table === "SystemSettings") {
    expect(emitEvent).toHaveBeenCalledWith(
      "cleanup_warning",
      expect.any(String),
      expect.objectContaining({ failureCount: 1 }),
    );
    expect(updateProgress).toHaveBeenCalledWith(
      expect.objectContaining({ cleanupFailureCount: 1 }),
    );
  }
});

it("reads the number of hours to keep temporary files on each run", async () => {
  const files = {
    three: await temp("three.upload", 3 * HOUR_MS),
    six: await temp("six.upload", 6 * HOUR_MS),
  };
  await insert("SystemSettings", {
    id: "singleton",
    uploadStagingRetentionHours: 5,
  });
  const job = await newJob("staging.cleanup");
  await handleStagingCleanup(job, storagePaths);
  expect(await areThere(files)).toEqual({ three: true, six: false });
  await sql(`UPDATE "SystemSettings" SET "uploadStagingRetentionHours" = 2`);
  await handleStagingCleanup(job, storagePaths);
  expect(await areThere(files)).toEqual({ three: false, six: false });
});

it("recovers an upload that stopped while it was being saved", async () => {
  const quiet = ago(6 * MINUTE_MS);
  const stopped = async (
    name: string,
    values: Record<string, unknown> = {},
    tmpPath?: string,
  ) =>
    upload({
      id: name,
      status: "committing",
      updatedAt: quiet,
      tmpPath: tmpPath ?? (await temp(`${name}.upload`)),
      ...values,
    });
  await stopped("present");
  await stopped("missing", {}, path.join(storagePaths.tmpRoot, "missing"));
  await stopped("replacement", { conflictStrategy: "replace" });
  await stopped("live", { updatedAt: ago(30 * 1000) });

  const warnings = await cleanupUploadSessionLifecycle({ storagePaths });

  const present =
    "Recovered stale committing session: original staging file is present.";
  const missing = "Commit outcome ambiguous: original staging path is missing.";
  expect(warnings.sort()).toEqual([
    `missing: ${missing}`,
    `present: ${present}`,
    `replacement: ${present}`,
  ]);
  const state = async (id: string) => {
    const saved = (await row("UploadSession", id))!;
    return [saved.status, saved.cleanupAttemptCount, saved.cleanupLastError];
  };
  expect(await state("present")).toEqual(["receiving", 1, present]);
  expect(await state("missing")).toEqual(["committing", 1, missing]);
  expect(await state("replacement")).toEqual(["receiving", 1, present]);
  expect(await state("live")).toEqual(["committing", 0, null]);
});

it("keeps the temporary files an unfinished storage change names", async () => {
  const files = {
    source: await temp("derivatives/publishing.jpg.tmp"),
    target: await temp("archives/publishing.zip.tmp"),
    finished: await temp("derivatives/finished.jpg.tmp"),
    fresh: await temp("derivatives/fresh.jpg.tmp", HOUR_MS),
    unknown: await temp("derivatives/not-a-preview.bin"),
  };
  const change = async (status: string, step: Record<string, unknown>) => {
    const mutation = await insert("StorageMutation", {
      kind: "derivative_publish",
      status,
      ownerUserId: owner.id,
      intentJson: {},
    });
    await insert("StorageMutationStep", {
      mutationId: mutation.id,
      ordinal: 0,
      action: "rename",
      ...step,
    });
  };
  await change("preparing", {
    sourceKey: "tmp/derivatives/publishing.jpg.tmp",
    targetKey: "derivatives/publishing.jpg",
  });
  await change("recovery_required", {
    targetKey: "tmp/archives/publishing.zip.tmp",
  });
  await change("succeeded", {
    sourceKey: "tmp/derivatives/finished.jpg.tmp",
  });

  await handleStagingCleanup(await newJob("staging.cleanup"), storagePaths);

  expect(await areThere(files)).toEqual({
    source: true,
    target: true,
    finished: false,
    fresh: true,
    unknown: true,
  });
  await sql(`DELETE FROM "StorageMutation" WHERE "ownerUserId" = $1`, [
    owner.id,
  ]);
});

const trashedOn = async (ids: string[], days: number) => {
  const at = ago(days * DAY_MS).toISOString();
  for (const table of ["File", "Folder"])
    await sql(`UPDATE "${table}" SET "deletedAt" = $1 WHERE id = ANY($2)`, [
      at,
      ids,
    ]);
  await sql(
    `UPDATE "TrashEntry" SET "deletedAt" = $1 WHERE "rootEntityId" = ANY($2)`,
    [at, ids],
  );
};

const leftOver = async () =>
  [
    ...(await rows("Folder", `"ownerUserId" = $1 AND NOT "isFilesRoot"`, [
      owner.id,
    ])),
    ...(await rows("File", `"ownerUserId" = $1`, [owner.id])),
  ]
    .map((item) => String(item.name ?? item.originalName))
    .sort();

it("deletes a folder on its own date, not on the date of the one around it", async () => {
  const live = await createFolder(owner, owner.rootId, "Live");
  const oldInLive = await createFolder(owner, live.id, "Old in live");
  const file = await createStoredFile(
    owner,
    oldInLive.id,
    "Live/Old in live/a.txt",
  );
  await mkdir(getStoragePath(`files/${owner.id}/Recent/Together`), {
    recursive: true,
  });
  await mkdir(getStoragePath(`files/${owner.id}/Recent/Earlier`));
  const recent = await createFolder(owner, owner.rootId, "Recent");
  const together = await createFolder(owner, recent.id, "Together");
  const earlier = await createFolder(owner, recent.id, "Earlier");
  await service.trashFolder({ ...owner.actor, folderId: oldInLive.id });
  await service.trashFolder({ ...owner.actor, folderId: earlier.id });
  await service.trashFolder({ ...owner.actor, folderId: recent.id });
  await trashedOn([oldInLive.id, file.id, earlier.id], 40);
  // Trashed with its parent, so it stays with it whatever its own date says.
  await trashedOn([recent.id], 5);
  await trashedOn([together.id], 40);
  const key = (await row("File", file.id))!.storageKey as string;
  expect(await isThere(getStoragePath(key))).toBe(true);

  await handleTrashRetention(await newJob("trash.retention"), storagePaths);

  expect(await leftOver()).toEqual(["Live", "Recent", "Together"]);
  expect(await isThere(getStoragePath(key))).toBe(false);
});

it("leaves folders trashed before 1.0 and still cleans up the rest", async () => {
  const old = await createFolder(owner, owner.rootId, "Old");
  const inOld = await createStoredFile(owner, old.id, "Old/a.txt");
  const loose = await createStoredFile(owner, owner.rootId, "loose.txt");
  const later = await createStoredFile(owner, owner.rootId, "later.txt");
  await service.trashFolder({ ...owner.actor, folderId: old.id });
  await sql(
    `UPDATE "TrashEntry" SET "layoutVersion" = 'legacy', "treeManifestDigest" = NULL WHERE "rootEntityId" = $1`,
    [old.id],
  );
  await service.trashFile({ ...owner.actor, fileId: loose.id });
  await trashedOn([old.id, inOld.id, loose.id], 40);

  await handleTrashRetention(await newJob("trash.retention"), storagePaths);
  expect(await leftOver()).toEqual(["Old", "a.txt", "later.txt"]);

  await service.trashFile({ ...owner.actor, fileId: later.id });
  await expect(emptyTrash(owner.actor)).resolves.toMatchObject({
    status: "succeeded",
  });
  expect(await leftOver()).toEqual(["Old", "a.txt"]);

  await expect(
    service.restoreFolder({ ...owner.actor, folderId: old.id }),
  ).rejects.toMatchObject({ code: "FOLDER_TRASH_TOO_OLD" });
  expect(await leftOver()).toEqual(["Old", "a.txt"]);
});

it("empties everybody else's old trash when one person's is stuck", async () => {
  const people = [
    await createOwner(),
    await createOwner(),
    await createOwner(),
  ];
  const old: { fileId: string; ownerId: string }[] = [];
  for (const person of people) {
    const file = await createStoredFile(person, person.rootId, "old.txt");
    await service.trashFile({ ...person.actor, fileId: file.id });
    await trashedOn([file.id], 40);
    old.push({ fileId: file.id, ownerId: person.id });
  }
  // The files go in this order, so everybody else comes after the stuck one.
  const stuck = old.sort((a, b) => (a.fileId < b.fileId ? -1 : 1))[0]!;
  const blocker = await insert("StorageMutation", {
    kind: "file_restore",
    status: "running",
    ownerUserId: stuck.ownerId,
    intentJson: {},
  });
  await insert("StorageMutationResource", {
    mutationId: blocker.id,
    resourceKey: `owner:${stuck.ownerId}`,
    fenceToken: 0,
  });

  await expect(
    handleTrashRetention(await newJob("trash.retention"), storagePaths),
  ).rejects.toThrow("Another durable storage mutation");

  const left = await Promise.all(
    old.map(({ ownerId }) => rows("File", `"ownerUserId" = $1`, [ownerId])),
  );
  expect(left.flat().map(({ ownerUserId }) => ownerUserId)).toEqual([
    stuck.ownerId,
  ]);
  await sql(`DELETE FROM "StorageMutation" WHERE id = $1`, [blocker.id]);
});

it("finishes the same cleanup after a stop, and keeps what was restored", async () => {
  const trash = async (name: string) => {
    const file = await createStoredFile(owner, owner.rootId, name);
    await service.trashFile({ ...owner.actor, fileId: file.id });
    await trashedOn([file.id], 40);
    return file;
  };
  const files = [await trash("one.txt"), await trash("two.txt")];
  // Another storage change holds both files, so the first try stops.
  const blocker = await insert("StorageMutation", {
    kind: "file_restore",
    status: "running",
    ownerUserId: owner.id,
    intentJson: {},
  });
  for (const file of files)
    await insert("StorageMutationResource", {
      mutationId: blocker.id,
      resourceKey: storagePathResourceKey(
        owner.id,
        (await row("File", file.id))!.storageKey as string,
      ),
      fenceToken: 0,
    });
  const job = await newJob("trash.retention");
  await expect(handleTrashRetention(job, storagePaths)).rejects.toThrow(
    "Another durable storage mutation",
  );
  expect(await leftOver()).toEqual(["one.txt", "two.txt"]);

  await sql(`DELETE FROM "StorageMutation" WHERE id = $1`, [blocker.id]);
  await sql(
    `UPDATE "StorageMutation" SET "leaseExpiresAt" = NULL, "leaseOwner" = NULL, "nextAttemptAt" = NULL
      WHERE kind = 'trash_retention'`,
  );
  await service.restoreFile({ ...owner.actor, fileId: files[1]!.id });
  await insert("SystemSettings", { id: "singleton", trashRetentionDays: 35 });
  await handleTrashRetention(job, storagePaths);

  expect(await leftOver()).toEqual(["two.txt"]);
  expect(
    await rows(
      "StorageMutation",
      `kind = 'trash_retention' AND "ownerUserId" = $1`,
      [owner.id],
    ),
  ).toHaveLength(1);
});

it("does nothing when an item comes back between the list and the delete", async () => {
  const folder = await createFolder(owner, owner.rootId, "Back again");
  const file = await createStoredFile(owner, folder.id, "Back again/a.txt");
  await service.trashFolder({ ...owner.actor, folderId: folder.id });
  await trashedOn([folder.id, file.id], 40);
  // The storage change that restores it commits as soon as the job lists it.
  await sql(`CREATE FUNCTION restore_now() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      UPDATE "Folder" SET "deletedAt" = now(), "storageRevision" = "storageRevision" + 1
       WHERE "ownerUserId" = NEW."ownerUserId" AND "deletedAt" IS NOT NULL;
      RETURN NEW;
    END $$`);
  await sql(`CREATE TRIGGER restore_now AFTER INSERT ON "StorageMutation"
    FOR EACH ROW WHEN (NEW.kind = 'trash_retention') EXECUTE FUNCTION restore_now()`);
  try {
    await handleTrashRetention(await newJob("trash.retention"), storagePaths);
  } finally {
    await sql(`DROP FUNCTION restore_now() CASCADE`);
  }
  expect(await leftOver()).toEqual(["Back again", "a.txt"]);
  const key = (await row("File", file.id))!.storageKey as string;
  expect(await isThere(getStoragePath(key))).toBe(true);
});
