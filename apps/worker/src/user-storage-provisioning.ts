import { randomUUID } from "node:crypto";
import path from "node:path";
import { lstat } from "node:fs/promises";

import { getDb } from "@staaash/db/client";
import { EMPTY_TREE_MANIFEST_DIGEST } from "@staaash/db/storage-mutation-executor";
import { runWorkerStorageMutation } from "./durable-storage-mutation.js";

import type { WorkerStoragePaths } from "./storage-maintenance.js";

type ProvisioningRoot = {
  id: string;
  ownerUserId: string;
  storageRevision: number;
  storageId: string;
};

const provisioningRootKeys = (root: ProvisioningRoot) => [
  path.posix.join("files", root.storageId),
  path.posix.join(".trash", root.storageId),
];

const buildProvisioningSteps = async (
  root: ProvisioningRoot,
  storagePaths: WorkerStoragePaths,
) => {
  const steps = [];
  for (const targetKey of provisioningRootKeys(root)) {
    const targetPath = path.resolve(
      storagePaths.filesRoot,
      ...targetKey.split("/"),
    );
    try {
      const info = await lstat(targetPath);
      if (info.isDirectory() && !info.isSymbolicLink()) continue;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    steps.push({
      action: "mkdir" as const,
      targetKey,
      expectedNodeType: "directory" as const,
      treeManifestDigest: EMPTY_TREE_MANIFEST_DIGEST,
    });
  }
  return steps;
};

const recoverProvisioningRoot = async ({
  root,
  existing,
  storagePaths,
}: {
  root: ProvisioningRoot;
  existing: Set<string>;
  storagePaths: WorkerStoragePaths;
}) => {
  const canonicalIdempotencyKey = `user-storage-provision:${root.ownerUserId}`;
  const steps = await buildProvisioningSteps(root, storagePaths);
  if (steps.length === 0 && existing.has(canonicalIdempotencyKey)) return false;
  const mutationId = randomUUID();
  const idempotencyKey = existing.has(canonicalIdempotencyKey)
    ? `user-storage-provision-repair:${root.ownerUserId}:${mutationId}`
    : canonicalIdempotencyKey;
  await runWorkerStorageMutation({
    mutationId,
    kind: "folder_create",
    ownerUserId: root.ownerUserId,
    idempotencyKey,
    requestHashPayload: {
      kind: "user_storage_provision",
      userId: root.ownerUserId,
      storageId: root.storageId,
    },
    metadataOperations: [],
    steps,
    entities: [
      {
        entityType: "folder",
        entityId: root.id,
        preRevision: root.storageRevision,
        postRevision: root.storageRevision,
        beforeJson: null,
        afterJson: null,
      },
    ],
    resultJson: { filesRootId: root.id },
    storagePaths,
  });
  return true;
};

export const recoverUnjournaledUserStorageProvisioning = async ({
  storagePaths,
}: {
  storagePaths: WorkerStoragePaths;
}) => {
  const db = getDb();
  const roots = await db
    .selectFrom("Folder")
    .innerJoin("User", "User.id", "Folder.ownerUserId")
    .select([
      "Folder.id",
      "Folder.ownerUserId",
      "Folder.storageRevision",
      "User.storageId",
    ])
    .where("Folder.isFilesRoot", "=", true)
    .execute();
  if (roots.length === 0) return 0;
  const keys = roots.map(
    (root) => `user-storage-provision:${root.ownerUserId}`,
  );
  const existing = new Set(
    (
      await db
        .selectFrom("StorageMutation")
        .select("idempotencyKey")
        .where("idempotencyKey", "in", keys)
        .execute()
    ).flatMap((mutation) => mutation.idempotencyKey ?? []),
  );
  let prepared = 0;
  for (const root of roots) {
    try {
      if (
        await recoverProvisioningRoot({
          root,
          existing,
          storagePaths,
        })
      ) {
        prepared += 1;
      }
    } catch (error) {
      console.warn("[worker] User storage provisioning recovery deferred.", {
        ownerUserId: root.ownerUserId,
        error: error instanceof Error ? error.message : "Unknown error.",
      });
    }
  }
  return prepared;
};
