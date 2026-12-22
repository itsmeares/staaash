import { randomUUID } from "node:crypto";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { z } from "zod";

import {
  readAccountDeleteStop,
  type AccountDeleteStop,
} from "@staaash/db/account-deletion";
import { getDb, toJson } from "@staaash/db/client";
import type { BackgroundJobRecord } from "@staaash/db/jobs";
import {
  findStorageMutationByIdempotencyKey,
  ownerResourceKey,
  type StorageMutationStepInput,
} from "@staaash/db/storage-mutations";
import {
  calculateStorageFileChecksum,
  captureTreeManifest,
  listStorageTree,
  resolveMutationStoragePath,
  type CapturedTreeEntry,
} from "@staaash/db/storage-mutation-executor";
import { ACTIVE_UPLOAD_SESSION_STATUSES } from "@staaash/db/upload-sessions";

import {
  calculateStorageChecksumIfPresent,
  runWorkerStorageMutation,
  StorageMutationOwnedError,
} from "../durable-storage-mutation.js";
import type { JobContext } from "../job-context.js";
import type { WorkerStoragePaths } from "../storage-maintenance.js";
import { cleanupUploadSessionLifecycle } from "./staging-cleanup.js";

export const accountDeletePayloadSchema = z.object({
  userId: z.string().min(1),
  includeUnknown: z.boolean().default(false),
});

const QUIET_WAIT_MS = 2 * 60 * 1000;
const QUIET_POLL_MS = 2_000;
const ROW_BATCH = 1_000;

type KnownFile = { sizeBytes: bigint; checksum: string | null };

const deleteKey = (job: BackgroundJobRecord) => `account-delete:${job.id}`;

const setStop = (userId: string, stop: AccountDeleteStop) =>
  getDb()
    .updateTable("User")
    .set({ deleteStopJson: toJson(stop) })
    .where("id", "=", userId)
    .returning("id")
    .executeTakeFirstOrThrow();

/**
 * Lets every change the person started finish first. Live uploads are cut
 * short and their staging is released here, since the scheduled cleanup
 * needs the job lane this delete holds. Only this person's uploads are
 * touched, so another person's slow upload cannot hold the delete up. A change waiting on the review page
 * stops the delete until the owner fixes it.
 */
const waitForQuietStorage = async (
  userId: string,
  ownKey: string,
  storagePaths: WorkerStoragePaths,
  signal: AbortSignal,
): Promise<AccountDeleteStop | null> => {
  const db = getDb();
  const deadline = Date.now() + QUIET_WAIT_MS;
  for (;;) {
    // Repeated each pass: the cleanup hands a dead commit back as a live
    // upload, and releases one batch at a time.
    const now = new Date();
    await db
      .updateTable("UploadSession")
      .set({ expiresAt: now })
      .where("ownerUserId", "=", userId)
      .where("status", "in", [...ACTIVE_UPLOAD_SESSION_STATUSES])
      .where("expiresAt", ">", now)
      .execute();
    const warnings = await cleanupUploadSessionLifecycle({
      scope: { ownerUserId: userId },
      storagePaths,
      stagingTtlMs: null,
      now,
    });
    const [stopped, unfinished, staging] = await Promise.all([
      db
        .selectFrom("StorageMutation")
        .select("id")
        .where("ownerUserId", "=", userId)
        .where("status", "=", "recovery_required")
        .limit(1)
        .executeTakeFirst(),
      db
        .selectFrom("StorageMutation")
        .select("id")
        .where("ownerUserId", "=", userId)
        .where("status", "not in", ["succeeded", "aborted"])
        // This job's own delete, left by a crash, finishes below.
        .where("idempotencyKey", "is distinct from", ownKey)
        .limit(1)
        .executeTakeFirst(),
      db
        .selectFrom("UploadSession")
        .select("id")
        .where("ownerUserId", "=", userId)
        .where("stagingReleasedAt", "is", null)
        .limit(1)
        .executeTakeFirst(),
    ]);
    if (stopped) return { reason: "review", mutationId: stopped.id };
    if (!unfinished && !staging) return null;
    if (Date.now() > deadline) {
      throw new Error(
        [
          "Waiting for this account's last changes to finish.",
          ...warnings,
        ].join(" "),
      );
    }
    await delay(QUIET_POLL_MS, undefined, { signal });
  }
};

const loadKnownFiles = async (userId: string) => {
  const db = getDb();
  const [files, versions] = await Promise.all([
    db
      .selectFrom("File")
      .select(["storageKey", "sizeBytes", "contentChecksum"])
      .where("ownerUserId", "=", userId)
      .execute(),
    db
      .selectFrom("FileVersion")
      .select(["storageKey", "sizeBytes", "contentChecksum"])
      .where("ownerUserId", "=", userId)
      .execute(),
  ]);
  return new Map<string, KnownFile>(
    [...files, ...versions].map((row) => [
      row.storageKey,
      { sizeBytes: row.sizeBytes, checksum: row.contentChecksum },
    ]),
  );
};

/**
 * Moves a folder that holds only this person's bytes into quarantine, then
 * deletes it there, so a crash halfway through the delete can still finish.
 * The manifest mirrors the disk; checksums come from the database where it
 * knows the file, so originals are not read again. A file the database does
 * not know is counted, unless it can be rebuilt or the owner chose to delete
 * unknown files, in which case it is read.
 */
const planTreeDelete = async ({
  filesRoot,
  rootKey,
  quarantineKey,
  known,
  readUnknown,
}: {
  filesRoot: string;
  rootKey: string;
  quarantineKey: string;
  known: Map<string, KnownFile>;
  readUnknown: boolean;
}): Promise<{
  steps: StorageMutationStepInput[];
  unknown: number;
} | null> => {
  const treeRoot = resolveMutationStoragePath(filesRoot, rootKey);
  const tree = await listStorageTree(treeRoot);
  if (!tree) return null;
  const entries: CapturedTreeEntry[] = [];
  let unknown = 0;
  for (const entry of tree) {
    if (entry.kind === "directory") {
      entries.push(entry);
      continue;
    }
    const storageKey = `${rootKey}/${entry.relativeKey}`;
    const record = known.get(storageKey);
    const checksum =
      record?.checksum && record.sizeBytes === entry.sizeBytes
        ? record.checksum
        : readUnknown
          ? await calculateStorageFileChecksum(filesRoot, storageKey)
          : null;
    if (!checksum) {
      unknown += 1;
      continue;
    }
    entries.push({ ...entry, checksum });
  }
  if (unknown > 0) return { steps: [], unknown };
  const treeManifestDigest = await captureTreeManifest(
    treeRoot,
    async () => entries,
  );
  return {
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
    unknown: 0,
  };
};

const planArchiveDeletes = async (userId: string, filesRoot: string) => {
  const archives = await getDb()
    .selectFrom("ZipArchive")
    .select("storageKey")
    .where("userId", "=", userId)
    .where("storageKey", "is not", null)
    .execute();
  const steps: StorageMutationStepInput[] = [];
  for (const { storageKey } of archives) {
    const checksum = await calculateStorageChecksumIfPresent(
      filesRoot,
      storageKey!,
    );
    if (!checksum) continue;
    steps.push({
      action: "delete_file",
      targetKey: storageKey!,
      expectedNodeType: "file",
      expectedChecksum: checksum,
    });
  }
  return steps;
};

/**
 * The steps that delete every byte this person stored, or the number of
 * files the owner has to decide about first.
 */
const planAccountDelete = async ({
  userId,
  storageId,
  includeUnknown,
  filesRoot,
}: {
  userId: string;
  storageId: string;
  includeUnknown: boolean;
  filesRoot: string;
}) => {
  const known = await loadKnownFiles(userId);
  const quarantine = path.posix.join("tmp", "quarantine", randomUUID());
  const roots = [
    { rootKey: `files/${storageId}`, readUnknown: includeUnknown },
    { rootKey: `.trash/${storageId}`, readUnknown: includeUnknown },
    { rootKey: `versions/${storageId}`, readUnknown: includeUnknown },
    // Previews can always be made again, so their bytes never need a choice.
    { rootKey: `derivatives/${userId}`, readUnknown: true },
  ];
  const steps: StorageMutationStepInput[] = [];
  let unknown = 0;
  for (const root of roots) {
    const plan = await planTreeDelete({
      filesRoot,
      known,
      quarantineKey: path.posix.join(quarantine, root.rootKey),
      ...root,
    });
    unknown += plan?.unknown ?? 0;
    steps.push(...(plan?.steps ?? []));
  }
  if (unknown > 0) return { steps: [], unknown };
  steps.push(...(await planArchiveDeletes(userId, filesRoot)));
  return { steps, unknown: 0 };
};

/** A delete this job already started: done, stopped, or still recovering. */
const priorDelete = async (idempotencyKey: string) => {
  const existing = await findStorageMutationByIdempotencyKey(idempotencyKey);
  if (!existing || existing.status === "succeeded") return existing;
  if (existing.status === "recovery_required") return existing;
  throw new StorageMutationOwnedError(existing.id);
};

const reviewStop = (mutationId: string): AccountDeleteStop => ({
  reason: "review",
  mutationId,
});

/**
 * Deletes every byte this person stored, as one journal mutation. Returns a
 * stop when the owner has to choose first; nothing is deleted then.
 */
const deleteStoredBytes = async ({
  job,
  userId,
  storageId,
  includeUnknown,
  storagePaths,
  signal,
}: {
  job: BackgroundJobRecord;
  userId: string;
  storageId: string;
  includeUnknown: boolean;
  storagePaths: WorkerStoragePaths;
  signal: AbortSignal;
}): Promise<AccountDeleteStop | null> => {
  const idempotencyKey = deleteKey(job);
  const prior = await priorDelete(idempotencyKey);
  if (prior) {
    return prior.status === "succeeded" ? null : reviewStop(prior.id);
  }
  const { steps, unknown } = await planAccountDelete({
    userId,
    storageId,
    includeUnknown,
    filesRoot: storagePaths.filesRoot,
  });
  if (unknown > 0) return { reason: "unknown_files", files: unknown };
  if (steps.length === 0) return null;
  try {
    await runWorkerStorageMutation({
      kind: "account_delete",
      ownerUserId: userId,
      idempotencyKey,
      metadataOperations: [],
      steps,
      storagePaths,
      requestHashPayload: { kind: "account_delete", userId, jobId: job.id },
      // The whole account, so nothing else of theirs can start meanwhile.
      resourceKeys: [ownerResourceKey(userId)],
      signal,
    });
  } catch (error) {
    if (!(error instanceof StorageMutationOwnedError)) throw error;
    const stopped = await findStorageMutationByIdempotencyKey(idempotencyKey);
    if (stopped?.status !== "recovery_required") throw error;
    return reviewStop(stopped.id);
  }
  return null;
};

/** The rows go after the bytes, the person last. */
const deleteAccountRows = async (userId: string) => {
  const db = getDb();
  // A version holds its file, so versions go first.
  await db
    .deleteFrom("FileVersion")
    .where("ownerUserId", "=", userId)
    .execute();
  // In batches, so the folder tree lock is never held for long.
  for (;;) {
    const batch = await db
      .selectFrom("File")
      .select("id")
      .where("ownerUserId", "=", userId)
      .limit(ROW_BATCH)
      .execute();
    if (batch.length === 0) break;
    await db
      .deleteFrom("File")
      .where(
        "id",
        "in",
        batch.map((file) => file.id),
      )
      .execute();
  }
  // These name the person without a foreign key.
  await db
    .deleteFrom("StorageChange")
    .where("ownerUserId", "=", userId)
    .execute();
  await db
    .deleteFrom("UploadSession")
    .where("ownerUserId", "=", userId)
    .execute();
  await db.deleteFrom("DeviceAuthCode").where("userId", "=", userId).execute();
  await db
    .deleteFrom("StorageMutation")
    .where("ownerUserId", "=", userId)
    .execute();
  // Folders, sessions, shares, trash, favorites and the rest go with it.
  await db
    .deleteFrom("User")
    .where("id", "=", userId)
    .returning("id")
    .executeTakeFirstOrThrow();
};

export const handleAccountDelete = async (
  job: BackgroundJobRecord,
  storagePaths: WorkerStoragePaths,
  context: Pick<JobContext, "signal">,
) => {
  const { userId, includeUnknown } = accountDeletePayloadSchema.parse(
    job.payloadJson,
  );
  const user = await getDb()
    .selectFrom("User")
    .select(["storageId", "deletingAt", "deleteStopJson"])
    .where("id", "=", userId)
    .executeTakeFirst();
  // Already gone, kept by the owner, or waiting for the owner's choice.
  if (!user?.deletingAt || readAccountDeleteStop(user.deleteStopJson)) {
    return;
  }
  const stop =
    (await waitForQuietStorage(
      userId,
      deleteKey(job),
      storagePaths,
      context.signal,
    )) ??
    (await deleteStoredBytes({
      job,
      userId,
      storageId: user.storageId,
      includeUnknown,
      storagePaths,
      signal: context.signal,
    }));
  if (stop) {
    await setStop(userId, stop);
    return;
  }
  await deleteAccountRows(userId);
};
