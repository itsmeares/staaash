import { randomUUID } from "node:crypto";
import { mkdir, readdir } from "node:fs/promises";
import { beforeAll, expect, it } from "vite-plus/test";
import {
  getDb,
  type Database,
  type Insertable,
  sql,
  toJson,
} from "@staaash/db/client";
import {
  prepareStorageMutation,
  pruneFinishedStorageMutations,
  pruneSucceededStorageMutationResults,
} from "@staaash/db/storage-mutations";
import { pruneOldRecords } from "../../worker/src/handlers/staging-cleanup.js";
import { clearTrash, startClearTrash } from "./files/clear-trash";
import { createFilesService } from "./files/service";
import { getStoragePath } from "./storage";
import { countRows } from "./count-rows.test-helper";

const db = getDb();
const service = createFilesService();
const cutoff = new Date("2020-01-01T00:00:00.000Z");
const longAgo = new Date("2019-06-01T00:00:00.000Z");

const createMutation = (
  ownerUserId: string,
  data: Partial<Insertable<Database["StorageMutation"]>>,
) =>
  db
    .insertInto("StorageMutation")
    .values({
      kind: "test",
      status: "succeeded",
      ownerUserId,
      intentJson: toJson({}),
      resultJson: toJson({ kept: true }),
      completedAt: longAgo,
      ...data,
    })
    .returningAll()
    .executeTakeFirstOrThrow();

const rowState = async (id: string) => {
  const [row] = (
    await sql<{
      version: string;
      result: string | null;
    }>`SELECT xmin::text AS version, jsonb_typeof("resultJson"::jsonb) AS result FROM "StorageMutation" WHERE id = ${id}`.execute(
      db,
    )
  ).rows;
  return row;
};

it("clears each old result once and leaves results that are still needed", async () => {
  const id = randomUUID();
  const { id: ownerUserId } = await db
    .insertInto("User")
    .values({ id, email: `${id}@retention.test`, storageId: `storage-${id}` })
    .returningAll()
    .executeTakeFirstOrThrow();
  const old = await createMutation(ownerUserId, {});
  const recent = await createMutation(ownerUserId, { completedAt: new Date() });
  const runningParent = await createMutation(ownerUserId, {
    status: "running",
    completedAt: null,
  });
  const waitingChild = await createMutation(ownerUserId, {
    parentId: runningParent.id,
  });
  // Releases before this fix cleared results to a JSON null.
  const clearedBefore = await createMutation(ownerUserId, {
    resultJson: toJson(null),
  });
  const clearedBeforeState = await rowState(clearedBefore.id);

  expect(await pruneSucceededStorageMutationResults(cutoff)).toBe(1);

  const oldState = await rowState(old.id);
  expect(oldState.result).toBeNull();
  expect((await rowState(recent.id)).result).toBe("object");
  expect((await rowState(waitingChild.id)).result).toBe("object");
  expect(await rowState(clearedBefore.id)).toEqual(clearedBeforeState);

  expect(await pruneSucceededStorageMutationResults(cutoff)).toBe(0);
  expect(await rowState(old.id)).toEqual(oldState);
});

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

const drive = async () => {
  const id = randomUUID();
  await db
    .insertInto("User")
    .values({ id, email: `${id}@retention.test`, storageId: id })
    .execute();
  const root = await db
    .insertInto("Folder")
    .values({ ownerUserId: id, name: "Files", isFilesRoot: true })
    .returningAll()
    .executeTakeFirstOrThrow();
  await mkdir(getStoragePath(`files/${id}`), { recursive: true });
  const actor = { actorUserId: id, actorRole: "member" as const };
  return {
    id,
    actor,
    upload: (
      files: Record<string, string>,
      conflictStrategy: "fail" | "replace" = "fail",
      text = "first",
    ) =>
      service.uploadFiles({
        ...actor,
        folderId: root.id,
        items: Object.entries(files).map(([name, idempotencyKey]) => ({
          clientKey: name,
          originalName: name,
          conflictStrategy,
          idempotencyKey,
          file: new File([text], name, { type: "text/plain" }),
        })),
      }),
  };
};

/** Everything a person could see change: the rows, the disk, and the journal. */
const everything = async (ownerUserId: string) => ({
  files: await db
    .selectFrom("File")
    .selectAll()
    .where("ownerUserId", "=", ownerUserId)
    .orderBy("id")
    .execute(),
  versions: await countRows(
    db.selectFrom("FileVersion").where("ownerUserId", "=", ownerUserId),
  ),
  journal: await countRows(
    db.selectFrom("StorageMutation").where("ownerUserId", "=", ownerUserId),
  ),
  disk: (
    await readdir(getStoragePath(`files/${ownerUserId}`), { recursive: true })
  ).sort(),
  staged: (await readdir(getStoragePath("tmp"), { recursive: true })).sort(),
});

const deleteRecords = async (ownerUserId: string) => {
  await db
    .updateTable("StorageMutation")
    .set({ completedAt: longAgo })
    .where("ownerUserId", "=", ownerUserId)
    .execute();
  await pruneFinishedStorageMutations();
  expect(
    await countRows(
      db.selectFrom("StorageMutation").where("ownerUserId", "=", ownerUserId),
    ),
  ).toBe(0);
};

const alreadyUsed = { code: "STORAGE_IDEMPOTENCY_KEY_REUSED", status: 409 };

it("refuses a late repeat of Empty trash instead of deleting newer trash", async () => {
  const { id, actor, upload } = await drive();
  const { uploadedFiles } = await upload({
    "old.txt": randomUUID(),
    "new.txt": randomUUID(),
  });
  const key = randomUUID();
  await service.trashFile({ ...actor, fileId: uploadedFiles[0]!.id });
  await clearTrash(actor, key);
  await service.trashFile({ ...actor, fileId: uploadedFiles[1]!.id });
  await deleteRecords(id);

  const before = await everything(id);
  expect(before.files.map((file) => file.originalName)).toEqual(["new.txt"]);
  await expect(clearTrash(actor, key)).rejects.toMatchObject(alreadyUsed);
  expect(await everything(id)).toEqual(before);

  // Nor does the repeat answer with a newer run that is still going.
  await startClearTrash(actor, randomUUID());
  await expect(startClearTrash(actor, key)).rejects.toMatchObject(alreadyUsed);
});

it("refuses a late repeat of a rename", async () => {
  const { id, actor, upload } = await drive();
  const { uploadedFiles } = await upload({ "a.txt": randomUUID() });
  const rename = (name: string, idempotencyKey: string) =>
    service.renameFile({
      ...actor,
      fileId: uploadedFiles[0]!.id,
      name,
      idempotencyKey,
    });
  const key = randomUUID();
  await rename("b.txt", key);
  await rename("c.txt", randomUUID());
  await deleteRecords(id);

  const before = await everything(id);
  await expect(rename("b.txt", key)).rejects.toMatchObject(alreadyUsed);
  expect(await everything(id)).toEqual(before);
});

it("refuses a late repeat of any file from a group upload", async () => {
  const { id, actor, upload } = await drive();
  const keys = { "a.txt": randomUUID(), "b.txt": randomUUID() };
  const { uploadedFiles } = await upload(keys);
  // Both files share one record, under the first file's key.
  expect(
    await countRows(
      db.selectFrom("StorageMutation").where("ownerUserId", "=", id),
    ),
  ).toBe(1);
  await upload({ "b.txt": randomUUID() }, "replace", "newer");
  await deleteRecords(id);

  const before = await everything(id);
  const second = { "b.txt": keys["b.txt"] };
  await expect(upload(second, "replace")).rejects.toMatchObject(alreadyUsed);
  await expect(
    upload({ "c.txt": randomUUID(), ...keys }),
  ).rejects.toMatchObject(alreadyUsed);
  expect(await everything(id)).toEqual(before);

  const fileId = uploadedFiles[1]!.id;
  await service.trashFile({ ...actor, fileId });
  await service.deleteFile({ ...actor, fileId });
  await expect(upload(second)).rejects.toMatchObject(alreadyUsed);
  expect(await countRows(db.selectFrom("File").where("id", "=", fileId))).toBe(
    0,
  );
});

it("keeps every record something may still read, and lets an old job run again", async () => {
  const { id: ownerUserId } = await drive();
  const old = async (
    name: string,
    data: Partial<Insertable<Database["StorageMutation"]>> = {},
  ) =>
    createMutation(ownerUserId, {
      id: `${name}:${ownerUserId}`,
      idempotencyKey: `${name}:${ownerUserId}`,
      kind: "file_move",
      createdAt: longAgo,
      ...data,
    });
  const open = { status: "recovery_required", completedAt: null };
  const childOf = (name: string) => ({ parentId: `${name}:${ownerUserId}` });

  await old("finished");
  await old("undone", { status: "aborted", idempotencyKey: null });
  await old("batch", { kind: "batch_move" });
  await old("batch-child", childOf("batch"));
  await old("job", { kind: "trash_retention" });

  await old("recent", { completedAt: new Date() });
  await old("stopped", open);
  await old("reviewed", { reviewedAt: longAgo });
  await old("review-notes", { reviewJson: toJson({}) });
  await old("review-keep", { kind: "storage_review_keep" });
  await old("user-storage-provision");
  await old("open-batch", { kind: "batch_move", ...open });
  await old("open-batch-child", childOf("open-batch"));
  await old("open-trash-run", { kind: "clear_trash", ...open });
  // It can end just before the run is stored, so its age does not matter.
  await old("purge-before-run", {
    kind: "file_purge",
    completedAt: new Date("2018-01-01"),
  });
  await old("linked");
  await db
    .insertInto("UploadSession")
    .values({
      ownerUserId,
      originalName: "a.txt",
      mimeType: "text/plain",
      totalSizeBytes: 5n,
      tmpPath: `tmp/${ownerUserId}`,
      conflictStrategy: "fail",
      status: "committing",
      expiresAt: longAgo,
      storageMutationId: `linked:${ownerUserId}`,
    })
    .execute();

  await pruneOldRecords();

  const left = await db
    .selectFrom("StorageMutation")
    .selectAll()
    .where("ownerUserId", "=", ownerUserId)
    .execute();
  expect(left.map((row) => row.id.split(":")[0]).sort()).toEqual([
    "linked",
    "open-batch",
    "open-batch-child",
    "open-trash-run",
    "purge-before-run",
    "recent",
    "review-keep",
    "review-notes",
    "reviewed",
    "stopped",
    "user-storage-provision",
  ]);

  const again = (name: string, kind: "file_move" | "trash_retention") =>
    prepareStorageMutation({
      id: randomUUID(),
      kind,
      ownerUserId,
      idempotencyKey: `${name}:${ownerUserId}`,
      intentJson: {},
      steps: [],
      resourceKeys: [],
    });
  await expect(again("finished", "file_move")).rejects.toMatchObject(
    alreadyUsed,
  );
  expect((await again("job", "trash_retention")).replayed).toBe(false);
});
