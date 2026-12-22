import { randomUUID } from "node:crypto";
import { access, mkdir, rename, writeFile } from "node:fs/promises";
import path from "node:path";

import { accountDeleteDedupeKey } from "@staaash/db/account-deletion";
import { getDb, getPrisma } from "@staaash/db/client";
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
import { createPrismaFilesRepository } from "../files/repository";
import { createFilesService } from "../files/service";
import { createSharingService } from "../sharing/service";
import { getAccountRemovalView } from "./account-removal";
import { getStoragePath, getStorageRoot } from "../storage";

const db = getPrisma();
const files = createFilesService();
const sharing = createSharingService({
  filesRepo: createPrismaFilesRepository(),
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
  ownerId = (
    (await db.user.findFirst({ where: { isOwner: true } })) ??
    (await db.user.create({
      data: {
        email: `${randomUUID()}@owner.test`,
        storageId: randomUUID(),
        passwordHash: "test-only",
        isOwner: true,
        isAdmin: true,
      },
    }))
  ).id;
});

const createPerson = async () => {
  const id = randomUUID();
  const user = await db.user.create({
    data: {
      id,
      email: `${id}@people.test`,
      storageId: id,
      passwordHash: "test-only",
    },
  });
  const root = await db.folder.create({
    data: { ownerUserId: id, name: "Files", isFilesRoot: true },
  });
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
  db.file.findFirstOrThrow({ where: { ownerUserId, originalName } });

const runDeleteJob = async (userId: string) => {
  const job = await db.backgroundJob.findFirstOrThrow({
    where: { dedupeKey: accountDeleteDedupeKey(userId), status: "queued" },
    orderBy: { createdAt: "desc" },
  });
  await handleAccountDelete(
    job as unknown as BackgroundJobRecord,
    storagePaths(),
    { signal: new AbortController().signal },
  );
  // What the job runner does when a handler returns.
  await db.backgroundJob.update({
    where: { id: job.id },
    data: { status: "succeeded" },
  });
  return job;
};

const turnOffAndDelete = async (user: { id: string; email: string }) => {
  await authService.turnOffUser(ownerId, user.id);
  await authService.deleteUser(ownerId, user.id, user.email);
};

const rowsLeft = async (userId: string) => ({
  users: await db.user.count({ where: { id: userId } }),
  files: await db.file.count({ where: { ownerUserId: userId } }),
  folders: await db.folder.count({ where: { ownerUserId: userId } }),
  versions: await db.fileVersion.count({ where: { ownerUserId: userId } }),
  shares: await db.shareLink.count({ where: { createdByUserId: userId } }),
  changes: await db.storageChange.count({ where: { ownerUserId: userId } }),
  mutations: await db.storageMutation.count({
    where: { ownerUserId: userId },
  }),
  archives: await db.zipArchive.count({ where: { userId } }),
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
  const trashed = await db.file.findUniqueOrThrow({ where: { id: old.id } });
  const version = await db.fileVersion.findFirstOrThrow({
    where: { fileId: notes.id },
  });
  const thumbKey = `derivatives/${person.user.id}/${notes.id}/thumb-480.jpg`;
  await mkdir(path.dirname(getStoragePath(thumbKey)), { recursive: true });
  await writeFile(getStoragePath(thumbKey), "fake thumbnail");
  await db.mediaDerivative.create({
    data: {
      fileId: notes.id,
      kind: "thumbnail",
      profile: "thumb-480",
      status: "ready",
      storageKey: thumbKey,
    },
  });
  const archiveId = randomUUID();
  const archiveKey = `archives/${archiveId}.zip`;
  await mkdir(path.dirname(getStoragePath(archiveKey)), { recursive: true });
  await writeFile(getStoragePath(archiveKey), "fake zip");
  await db.zipArchive.create({
    data: {
      id: archiveId,
      userId: person.user.id,
      contentKey: randomUUID(),
      idsJson: [notes.id],
      status: "ready",
      storageKey: archiveKey,
      expiresAt: new Date(Date.now() + 60_000),
    },
  });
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
    const session = await db.uploadSession.create({
      data: {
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
      },
    });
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
    db.uploadSession.findUniqueOrThrow({ where: { id: theirs.id } }),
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
    await db.user.findUniqueOrThrow({ where: { id: person.user.id } }),
  ).toMatchObject({ deleteStopJson: { reason: "unknown_files", files: 1 } });
  expect(await exists(known.storageKey)).toBe(true);
  expect(await exists(stray)).toBe(true);

  await authService.keepAccount(ownerId, person.user.id);
  expect(
    await db.user.findUniqueOrThrow({ where: { id: person.user.id } }),
  ).toMatchObject({ deletingAt: null, deleteStopJson: null });
  expect(
    (await db.user.findUniqueOrThrow({ where: { id: person.user.id } }))
      .disabledAt,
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
  const deleteFrom = getDb().deleteFrom.bind(getDb());
  const crash = vi.spyOn(getDb(), "deleteFrom").mockImplementation((table) => {
    if (table === "User") throw new Error("Worker stopped.");
    return deleteFrom(table);
  });

  const job = await db.backgroundJob.findFirstOrThrow({
    where: { dedupeKey: accountDeleteDedupeKey(person.user.id) },
  });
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
  const stopped = await db.storageMutation.create({
    data: {
      kind: "file_rename",
      status: "recovery_required",
      ownerUserId: person.user.id,
      intentJson: { version: 1, metadataOperations: [] },
      recoveryRequiredAt: new Date(),
    },
  });

  await turnOffAndDelete(person.user);
  await runDeleteJob(person.user.id);

  expect(
    await db.user.findUniqueOrThrow({ where: { id: person.user.id } }),
  ).toMatchObject({
    deleteStopJson: { reason: "review", mutationId: stopped.id },
  });
  expect(await exists(file.storageKey)).toBe(true);
  await expect(
    authService.keepAccount(ownerId, person.user.id),
  ).rejects.toMatchObject({ code: "DELETE_RUNNING" });

  await db.storageMutation.update({
    where: { id: stopped.id },
    data: { status: "aborted" },
  });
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
  const late = await db.session.create({
    data: {
      userId: person.user.id,
      tokenHash: randomUUID(),
      expiresAt: new Date(Date.now() + 60_000),
    },
  });

  await authService.turnOnUser(ownerId, person.user.id);

  expect(
    (await db.session.findUniqueOrThrow({ where: { id: late.id } })).revokedAt,
  ).not.toBeNull();
  // Pressing Turn on again leaves a sign-in made since then alone.
  const fresh = await db.session.create({
    data: {
      userId: person.user.id,
      tokenHash: randomUUID(),
      expiresAt: new Date(Date.now() + 60_000),
    },
  });
  await authService.turnOnUser(ownerId, person.user.id);
  expect(
    (await db.session.findUniqueOrThrow({ where: { id: fresh.id } })).revokedAt,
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
  await db.backgroundJob.updateMany({
    where: { dedupeKey: accountDeleteDedupeKey(person.user.id) },
    data: { status: "running", lockedAt: new Date() },
  });
  await db.user.update({
    where: { id: person.user.id },
    data: { deleteStopJson: { reason: "unknown_files", files: 1 } },
  });

  await expect(
    authService.resumeDelete(ownerId, person.user.id, { includeUnknown: true }),
  ).rejects.toMatchObject({ code: "DELETE_RUNNING" });
  expect(
    await db.user.findUniqueOrThrow({ where: { id: person.user.id } }),
  ).toMatchObject({ deleteStopJson: { reason: "unknown_files", files: 1 } });
});

it("shows a delete whose job was cancelled as stopped", async () => {
  const person = await createPerson();
  await turnOffAndDelete(person.user);
  const setJob = (status: "cancelled" | "succeeded") =>
    db.backgroundJob.updateMany({
      where: { dedupeKey: accountDeleteDedupeKey(person.user.id) },
      data: { status },
    });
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
    const { status } = await db.storageMutation.findUniqueOrThrow({
      where: { id: mutation.id },
    });
    if (status === "recovery_required") break;
    await db.storageMutation.update({
      where: { id: mutation.id },
      data: { leaseExpiresAt: new Date(0), nextAttemptAt: new Date(0) },
    });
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
    await db.storageMutation.findUniqueOrThrow({ where: { id: mutation.id } }),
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
