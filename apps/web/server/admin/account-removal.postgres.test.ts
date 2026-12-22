import { randomUUID } from "node:crypto";
import { access, mkdir, rename, writeFile } from "node:fs/promises";
import path from "node:path";

import { accountDeleteDedupeKey } from "@staaash/db/account-deletion";
import { getDb, toJson } from "@staaash/db/client";
import {
  calculateTreeManifestDigest,
  claimAndExecuteStorageMutation,
} from "@staaash/db/storage-mutation-executor";
import {
  applyStorageReviewChoice,
  executeReviewedStorageMutation,
  refreshStorageReviewInspection,
} from "@staaash/db/storage-review";
import type { BackgroundJobRecord } from "@staaash/db/jobs";
import { verifyCommittedStorageUsage } from "@staaash/db/reconciliation";
import {
  prepareStorageMutation,
  prepareStorageMutationParent,
} from "@staaash/db/storage-mutations";
import { beforeAll, expect, it, vi } from "vite-plus/test";

import { handleAccountDelete } from "../../../worker/src/handlers/account-delete.js";
import { authService } from "../auth/service";
import { createFilesRepository } from "../files/repository";
import { createFilesService } from "../files/service";
import { createSharingService } from "../sharing/service";
import { getAccountRemovalView } from "./account-removal";
import { getStoragePath, getStorageRoot } from "../storage";
import { countRows } from "../count-rows.test-helper";

const db = getDb();
const files = createFilesService();
const sharing = createSharingService({
  filesRepo: createFilesRepository(),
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

const exists = (storageKey: string) =>
  access(getStoragePath(storageKey)).then(
    () => true,
    () => false,
  );

let ownerId: string;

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
  ownerId = (
    (await db
      .selectFrom("User")
      .selectAll()
      .where("isOwner", "=", true)
      .executeTakeFirst()) ??
    (await db
      .insertInto("User")
      .values({
        email: `${randomUUID()}@owner.test`,
        storageId: randomUUID(),
        passwordHash: "test-only",
        isOwner: true,
        isAdmin: true,
      })
      .returningAll()
      .executeTakeFirstOrThrow())
  ).id;
});

const createPerson = async () => {
  const id = randomUUID();
  const user = await db
    .insertInto("User")
    .values({
      id,
      email: `${id}@people.test`,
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
  await mkdir(getStoragePath(`.trash/${id}`), { recursive: true });
  const actor = { actorUserId: id, actorRole: "member" as const };
  const upload = (name: string, content: string) =>
    files.uploadFiles({
      ...actor,
      folderId: root.id,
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
  return { user, root, actor, upload };
};

const fileNamed = (ownerUserId: string, originalName: string) =>
  db
    .selectFrom("File")
    .selectAll()
    .where("ownerUserId", "=", ownerUserId)
    .where("originalName", "=", originalName)
    .executeTakeFirstOrThrow();

const runDeleteJob = async (userId: string) => {
  const job = await db
    .selectFrom("BackgroundJob")
    .selectAll()
    .where("dedupeKey", "=", accountDeleteDedupeKey(userId))
    .where("status", "=", "queued")
    .orderBy("createdAt", "desc")
    .executeTakeFirstOrThrow();
  await handleAccountDelete(
    job as unknown as BackgroundJobRecord,
    storagePaths(),
    { signal: new AbortController().signal },
  );
  // What the job runner does when a handler returns.
  await db
    .updateTable("BackgroundJob")
    .set({ status: "succeeded" })
    .where("id", "=", job.id)
    .returning("id")
    .executeTakeFirstOrThrow();
  return job;
};

const turnOffAndDelete = async (user: { id: string; email: string }) => {
  await authService.turnOffUser(ownerId, user.id);
  await authService.deleteUser(ownerId, user.id, user.email);
};

const rowsLeft = async (userId: string) => ({
  users: await countRows(db.selectFrom("User").where("id", "=", userId)),
  files: await countRows(
    db.selectFrom("File").where("ownerUserId", "=", userId),
  ),
  folders: await countRows(
    db.selectFrom("Folder").where("ownerUserId", "=", userId),
  ),
  versions: await countRows(
    db.selectFrom("FileVersion").where("ownerUserId", "=", userId),
  ),
  shares: await countRows(
    db.selectFrom("ShareLink").where("createdByUserId", "=", userId),
  ),
  changes: await countRows(
    db.selectFrom("StorageChange").where("ownerUserId", "=", userId),
  ),
  mutations: await countRows(
    db.selectFrom("StorageMutation").where("ownerUserId", "=", userId),
  ),
  archives: await countRows(
    db.selectFrom("ZipArchive").where("userId", "=", userId),
  ),
});

const NONE = {
  users: 0,
  files: 0,
  folders: 0,
  versions: 0,
  shares: 0,
  changes: 0,
  mutations: 0,
  archives: 0,
};

it("removes every byte and row of a deleted account and leaves others alone", async () => {
  const person = await createPerson();
  const other = await createPerson();
  await person.upload("notes.txt", "one");
  await person.upload("notes.txt", "two");
  await person.upload("old.txt", "trash me");
  await other.upload("keep.txt", "not theirs");
  const notes = await fileNamed(person.user.id, "notes.txt");
  const old = await fileNamed(person.user.id, "old.txt");
  const keep = await fileNamed(other.user.id, "keep.txt");
  await files.trashFile({ ...person.actor, fileId: old.id });
  const trashed = await db
    .selectFrom("File")
    .selectAll()
    .where("id", "=", old.id)
    .executeTakeFirstOrThrow();
  const version = await db
    .selectFrom("FileVersion")
    .selectAll()
    .where("fileId", "=", notes.id)
    .executeTakeFirstOrThrow();
  const thumbKey = `derivatives/${person.user.id}/${notes.id}/thumb-480.jpg`;
  await mkdir(path.dirname(getStoragePath(thumbKey)), { recursive: true });
  await writeFile(getStoragePath(thumbKey), "fake thumbnail");
  await db
    .insertInto("MediaDerivative")
    .values({
      fileId: notes.id,
      kind: "thumbnail",
      profile: "thumb-480",
      status: "ready",
      storageKey: thumbKey,
    })
    .execute();
  const archiveId = randomUUID();
  const archiveKey = `archives/${archiveId}.zip`;
  await mkdir(path.dirname(getStoragePath(archiveKey)), { recursive: true });
  await writeFile(getStoragePath(archiveKey), "fake zip");
  await db
    .insertInto("ZipArchive")
    .values({
      id: archiveId,
      userId: person.user.id,
      contentKey: randomUUID(),
      idsJson: toJson([notes.id]),
      status: "ready",
      storageKey: archiveKey,
      expiresAt: new Date(Date.now() + 60_000),
    })
    .execute();
  const share = await sharing.createOrReissueShare({
    ...person.actor,
    targetType: "file",
    fileId: notes.id,
  });
  await expect(
    sharing.resolvePublicShare({ token: share.token }),
  ).resolves.toMatchObject({ kind: "file" });

  await turnOffAndDelete(person.user);

  await expect(
    sharing.resolvePublicShare({ token: share.token }),
  ).rejects.toMatchObject({ code: "SHARE_NOT_FOUND" });
  await runDeleteJob(person.user.id);

  expect(await rowsLeft(person.user.id)).toEqual(NONE);
  for (const key of [
    `files/${person.user.id}`,
    `.trash/${person.user.id}`,
    `versions/${person.user.id}`,
    `derivatives/${person.user.id}`,
    notes.storageKey,
    trashed.storageKey,
    version.storageKey,
    archiveKey,
  ]) {
    expect(await exists(key)).toBe(false);
  }
  expect(await exists(keep.storageKey)).toBe(true);
  expect(await rowsLeft(other.user.id)).toMatchObject({ users: 1, files: 1 });
  await expect(verifyCommittedStorageUsage()).resolves.toBeUndefined();
});

it("drops an unfinished upload itself and leaves other people's uploads alone", async () => {
  const person = await createPerson();
  const other = await createPerson();
  const halfUpload = async (
    owner: Awaited<ReturnType<typeof createPerson>>,
    expiresAt: Date,
  ) => {
    const tmpPath = path.join(storagePaths().tmpRoot, `${randomUUID()}.part`);
    await mkdir(path.dirname(tmpPath), { recursive: true });
    await writeFile(tmpPath, "half an upload");
    const session = await db
      .insertInto("UploadSession")
      .values({
        ownerUserId: owner.user.id,
        folderId: owner.root.id,
        originalName: "big.bin",
        mimeType: "application/octet-stream",
        totalSizeBytes: 100n,
        receivedBytes: 14n,
        tmpPath,
        conflictStrategy: "fail",
        status: "receiving",
        expiresAt,
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    return { id: session.id, tmpPath };
  };
  const mine = await halfUpload(person, new Date(Date.now() + 60 * 60_000));
  const theirs = await halfUpload(other, new Date(Date.now() - 60_000));

  await turnOffAndDelete(person.user);
  await runDeleteJob(person.user.id);

  expect(await rowsLeft(person.user.id)).toEqual(NONE);
  await expect(access(mine.tmpPath)).rejects.toThrow();
  // Expired, but only the scheduled cleanup may end it.
  await expect(
    db
      .selectFrom("UploadSession")
      .selectAll()
      .where("id", "=", theirs.id)
      .executeTakeFirstOrThrow(),
  ).resolves.toMatchObject({ status: "receiving", stagingReleasedAt: null });
  await expect(access(theirs.tmpPath)).resolves.toBeUndefined();
});

it("stops before deleting anything on a file it has no record of", async () => {
  const person = await createPerson();
  await person.upload("known.txt", "known");
  const known = await fileNamed(person.user.id, "known.txt");
  const stray = `files/${person.user.id}/stray.bin`;
  await writeFile(getStoragePath(stray), "copied in by hand");

  await turnOffAndDelete(person.user);
  await runDeleteJob(person.user.id);

  expect(
    await db
      .selectFrom("User")
      .selectAll()
      .where("id", "=", person.user.id)
      .executeTakeFirstOrThrow(),
  ).toMatchObject({ deleteStopJson: { reason: "unknown_files", files: 1 } });
  expect(await exists(known.storageKey)).toBe(true);
  expect(await exists(stray)).toBe(true);

  await authService.keepAccount(ownerId, person.user.id);
  expect(
    await db
      .selectFrom("User")
      .selectAll()
      .where("id", "=", person.user.id)
      .executeTakeFirstOrThrow(),
  ).toMatchObject({ deletingAt: null, deleteStopJson: null });
  expect(
    (
      await db
        .selectFrom("User")
        .selectAll()
        .where("id", "=", person.user.id)
        .executeTakeFirstOrThrow()
    ).disabledAt,
  ).not.toBeNull();

  await authService.deleteUser(ownerId, person.user.id, person.user.email);
  await runDeleteJob(person.user.id);
  await authService.resumeDelete(ownerId, person.user.id, {
    includeUnknown: true,
  });
  await runDeleteJob(person.user.id);

  expect(await rowsLeft(person.user.id)).toEqual(NONE);
  expect(await exists(stray)).toBe(false);
});

it("refuses new storage changes once the delete is confirmed", async () => {
  const person = await createPerson();
  await turnOffAndDelete(person.user);

  await expect(person.upload("late.txt", "too late")).rejects.toMatchObject({
    code: "ACCOUNT_DELETING",
  });
  expect(await exists(`files/${person.user.id}/late.txt`)).toBe(false);
});

it("finishes from where it stopped after a crash between bytes and rows", async () => {
  const person = await createPerson();
  await person.upload("a.txt", "a");
  const file = await fileNamed(person.user.id, "a.txt");
  await turnOffAndDelete(person.user);
  const deleteFrom = db.deleteFrom.bind(db);
  const crash = vi.spyOn(db, "deleteFrom").mockImplementation((table) => {
    if (table === "User") throw new Error("Worker stopped.");
    return deleteFrom(table);
  });

  const job = await db
    .selectFrom("BackgroundJob")
    .selectAll()
    .where("dedupeKey", "=", accountDeleteDedupeKey(person.user.id))
    .executeTakeFirstOrThrow();
  const run = () =>
    handleAccountDelete(job as unknown as BackgroundJobRecord, storagePaths(), {
      signal: new AbortController().signal,
    });
  await expect(run()).rejects.toThrow("Worker stopped.");
  expect(await exists(file.storageKey)).toBe(false);
  crash.mockRestore();

  await run();

  expect(await rowsLeft(person.user.id)).toEqual(NONE);
});

it("waits for the owner when one of the person's changes stopped for review", async () => {
  const person = await createPerson();
  await person.upload("a.txt", "a");
  const file = await fileNamed(person.user.id, "a.txt");
  const stopped = await db
    .insertInto("StorageMutation")
    .values({
      kind: "file_rename",
      status: "recovery_required",
      ownerUserId: person.user.id,
      intentJson: toJson({ version: 1, metadataOperations: [] }),
      recoveryRequiredAt: new Date(),
    })
    .returningAll()
    .executeTakeFirstOrThrow();

  await turnOffAndDelete(person.user);
  await runDeleteJob(person.user.id);

  expect(
    await db
      .selectFrom("User")
      .selectAll()
      .where("id", "=", person.user.id)
      .executeTakeFirstOrThrow(),
  ).toMatchObject({
    deleteStopJson: { reason: "review", mutationId: stopped.id },
  });
  expect(await exists(file.storageKey)).toBe(true);
  await expect(
    authService.keepAccount(ownerId, person.user.id),
  ).rejects.toMatchObject({ code: "DELETE_RUNNING" });

  await db
    .updateTable("StorageMutation")
    .set({ status: "aborted" })
    .where("id", "=", stopped.id)
    .returning("id")
    .executeTakeFirstOrThrow();
  await authService.resumeDelete(ownerId, person.user.id, {
    includeUnknown: false,
  });
  await runDeleteJob(person.user.id);

  expect(await rowsLeft(person.user.id)).toEqual(NONE);
});

it("signs out a session that slipped in while the account was turned off", async () => {
  const person = await createPerson();
  await authService.turnOffUser(ownerId, person.user.id);
  // A sign-in that passed its check just before the turn-off committed.
  const late = await db
    .insertInto("Session")
    .values({
      userId: person.user.id,
      tokenHash: randomUUID(),
      expiresAt: new Date(Date.now() + 60_000),
    })
    .returningAll()
    .executeTakeFirstOrThrow();

  await authService.turnOnUser(ownerId, person.user.id);

  expect(
    (
      await db
        .selectFrom("Session")
        .selectAll()
        .where("id", "=", late.id)
        .executeTakeFirstOrThrow()
    ).revokedAt,
  ).not.toBeNull();
  // Pressing Turn on again leaves a sign-in made since then alone.
  const fresh = await db
    .insertInto("Session")
    .values({
      userId: person.user.id,
      tokenHash: randomUUID(),
      expiresAt: new Date(Date.now() + 60_000),
    })
    .returningAll()
    .executeTakeFirstOrThrow();
  await authService.turnOnUser(ownerId, person.user.id);
  expect(
    (
      await db
        .selectFrom("Session")
        .selectAll()
        .where("id", "=", fresh.id)
        .executeTakeFirstOrThrow()
    ).revokedAt,
  ).toBeNull();
});

it("lets a batch move accepted before the delete finish its children", async () => {
  const person = await createPerson();
  const request = {
    ownerUserId: person.user.id,
    idempotencyKey: randomUUID(),
    requestHash: randomUUID(),
    intentJson: { version: 1, metadataOperations: [] },
  };
  // Like the files service: the parent holds no locks, its children do.
  const parent = await prepareStorageMutationParent({
    ...request,
    kind: "batch_move",
    resourceKeys: [],
  });
  const child = (parentId?: string) =>
    prepareStorageMutation({
      ...request,
      kind: "file_move",
      parentId,
      idempotencyKey: randomUUID(),
      steps: [],
    });
  await turnOffAndDelete(person.user);

  await expect(child(parent.mutation.id)).resolves.toBeDefined();
  await expect(child()).rejects.toMatchObject({ code: "ACCOUNT_DELETING" });
});

it("asks the owner to wait while an earlier delete attempt is still finishing", async () => {
  const person = await createPerson();
  await turnOffAndDelete(person.user);
  // The attempt has written its stop but not yet been marked done.
  await db
    .updateTable("BackgroundJob")
    .set({ status: "running", lockedAt: new Date() })
    .where("dedupeKey", "=", accountDeleteDedupeKey(person.user.id))
    .execute();
  await db
    .updateTable("User")
    .set({ deleteStopJson: toJson({ reason: "unknown_files", files: 1 }) })
    .where("id", "=", person.user.id)
    .returning("id")
    .executeTakeFirstOrThrow();

  await expect(
    authService.resumeDelete(ownerId, person.user.id, { includeUnknown: true }),
  ).rejects.toMatchObject({ code: "DELETE_RUNNING" });
  expect(
    await db
      .selectFrom("User")
      .selectAll()
      .where("id", "=", person.user.id)
      .executeTakeFirstOrThrow(),
  ).toMatchObject({ deleteStopJson: { reason: "unknown_files", files: 1 } });
});

it("shows a delete whose job was cancelled as stopped", async () => {
  const person = await createPerson();
  await turnOffAndDelete(person.user);
  const setJob = (status: "cancelled" | "succeeded") =>
    db
      .updateTable("BackgroundJob")
      .set({ status })
      .where("dedupeKey", "=", accountDeleteDedupeKey(person.user.id))
      .execute();
  const view = async () =>
    getAccountRemovalView(await authService.getUser(ownerId, person.user.id));

  expect((await view()).stuck).toBeNull();
  await setJob("cancelled");
  expect((await view()).stuck).toEqual(expect.any(String));
  // Done but still listed: the person is gone by the next read.
  await setJob("succeeded");
  expect((await view()).stuck).toBeNull();
});

/**
 * An account delete of the person's files and trash folders that stops on
 * the trash folder: a file was copied into it by hand after planning, so the
 * files folder is already in quarantine when it stops.
 */
const stopDeleteOnChangedTrash = async () => {
  const person = await createPerson();
  await person.upload("a.txt", "a");
  const roots = [
    `files/${person.user.storageId}`,
    `.trash/${person.user.storageId}`,
  ];
  const quarantine = `tmp/quarantine/${randomUUID()}`;
  const planned = await Promise.all(
    roots.map(async (root) => ({
      root,
      moved: `${quarantine}/${root}`,
      treeManifestDigest: await calculateTreeManifestDigest(
        getStoragePath(root),
      ),
    })),
  );
  const { mutation } = await prepareStorageMutation({
    kind: "account_delete",
    ownerUserId: person.user.id,
    idempotencyKey: randomUUID(),
    requestHash: randomUUID(),
    intentJson: { version: 1, metadataOperations: [] },
    steps: [
      ...planned.map(({ root, moved, treeManifestDigest }) => ({
        action: "rename" as const,
        sourceKey: root,
        targetKey: moved,
        expectedNodeType: "directory" as const,
        treeManifestDigest,
      })),
      ...planned.map(({ moved, treeManifestDigest }) => ({
        action: "delete_tree" as const,
        targetKey: moved,
        expectedNodeType: "directory" as const,
        treeManifestDigest,
      })),
    ],
  });
  await writeFile(getStoragePath(`${roots[1]}/stray.bin`), "stray");
  for (let attempt = 0; attempt < 10; attempt += 1) {
    await claimAndExecuteStorageMutation({
      mutationId: mutation.id,
      filesRoot: getStorageRoot(),
      leaseOwner: `test:${randomUUID()}`,
      commitMetadata: async () => null,
    }).catch(() => undefined);
    const { status } = await db
      .selectFrom("StorageMutation")
      .selectAll()
      .where("id", "=", mutation.id)
      .executeTakeFirstOrThrow();
    if (status === "recovery_required") break;
    await db
      .updateTable("StorageMutation")
      .set({ leaseExpiresAt: new Date(0), nextAttemptAt: new Date(0) })
      .where("id", "=", mutation.id)
      .returning("id")
      .executeTakeFirstOrThrow();
  }
  expect(await exists(planned[0]!.moved)).toBe(true);
  const inspect = async () =>
    (await refreshStorageReviewInspection({
      mutationId: mutation.id,
      filesRoot: getStorageRoot(),
    }))!;
  return {
    person,
    mutation,
    roots,
    moved: planned[0]!.moved,
    trashMoved: planned[1]!.moved,
    inspect,
  };
};

it("lets the owner undo a delete that stopped on a folder that changed", async () => {
  const { person, mutation, roots, inspect } = await stopDeleteOnChangedTrash();

  const inspection = await inspect();
  const choices = inspection.choices.map((choice) => choice.id);
  expect(choices).toContain("undo");
  // Keeping would rewrite rows this change does not have.
  expect(choices).not.toContain("keep");
  const result = await applyStorageReviewChoice({
    mutationId: mutation.id,
    choice: "undo",
    seen: inspection.seen,
    filesRoot: getStorageRoot(),
    byUserId: ownerId,
  });
  if (result.outcome === "resumed") {
    await executeReviewedStorageMutation({
      mutationId: mutation.id,
      filesRoot: getStorageRoot(),
      leaseOwner: `test:${randomUUID()}`,
    });
  }

  // Put back before it deleted anything, so the next attempt plans again.
  expect(
    await db
      .selectFrom("StorageMutation")
      .selectAll()
      .where("id", "=", mutation.id)
      .executeTakeFirstOrThrow(),
  ).toMatchObject({ status: "aborted" });
  expect(await exists(`${roots[1]}/stray.bin`)).toBe(true);
  expect(
    await exists((await fileNamed(person.user.id, "a.txt")).storageKey),
  ).toBe(true);
});

it("does not offer undo once a folder it moved has changed", async () => {
  const { moved, inspect } = await stopDeleteOnChangedTrash();
  await writeFile(getStoragePath(`${moved}/late.bin`), "late");

  expect((await inspect()).choices.map((choice) => choice.id)).not.toContain(
    "undo",
  );
});

it("does not offer undo when the changed folder already reached quarantine", async () => {
  const { roots, trashMoved, inspect } = await stopDeleteOnChangedTrash();
  // As if the rename of the changed trash folder landed before the stop.
  await mkdir(path.dirname(getStoragePath(trashMoved)), { recursive: true });
  await rename(getStoragePath(roots[1]!), getStoragePath(trashMoved));

  const choices = (await inspect()).choices.map((choice) => choice.id);
  expect(choices).not.toContain("undo");
  expect(choices).toContain("retry");
});
