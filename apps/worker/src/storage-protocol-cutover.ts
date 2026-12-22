// Cutover scans intentionally use one preserve-or-report artifact policy.
// fallow-ignore-file code-duplication
import { randomUUID } from "node:crypto";
import path from "node:path";
import { lstat, readdir, rm } from "node:fs/promises";

import { type Db, getDb, getPrisma, sql } from "@staaash/db/client";
import {
  assertStorageFilesystemSupported,
  EMPTY_TREE_MANIFEST_DIGEST,
} from "@staaash/db/storage-mutation-executor";
import { createLegacyRecoveryRequiredMutation } from "@staaash/db/storage-mutations";
import {
  collectRestoreReconciliationIssues,
  handleRestoreReconciliation,
} from "./handlers/restore-reconciliation.js";
import { runWorkerStorageMutation } from "./durable-storage-mutation.js";

import type { WorkerStoragePaths } from "./storage-maintenance.js";
import {
  buildTrackedStorageKeys,
  isStorageKeyTracked,
} from "./storage-key-tracking.js";

const STORAGE_PROTOCOL_VERSION = 2;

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

const walkFiles = async (root: string, current = root): Promise<string[]> => {
  try {
    const entries = await readdir(current, { withFileTypes: true });
    const files: string[] = [];
    for (const entry of entries) {
      const candidate = path.resolve(current, entry.name);
      if (entry.isDirectory()) {
        files.push(...(await walkFiles(root, candidate)));
      } else if (entry.isFile()) {
        files.push(
          path.relative(root, candidate).split(path.sep).join(path.posix.sep),
        );
      }
    }
    return files;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
};

type ActiveUploadSession = { tmpPath: string };

const isActiveUploadPath = (
  key: string,
  sessions: ActiveUploadSession[],
  filesRoot: string,
) =>
  sessions.some(
    (session) =>
      path.resolve(session.tmpPath) ===
      path.resolve(filesRoot, ...key.split("/")),
  );

const looksLikeLegacyResidue = (key: string) => {
  const name = path.posix.basename(key);
  return (
    /^tmp\/(incoming|backup|quarantine|derivatives|archives|uploads|pending-delete)\//.test(
      key,
    ) ||
    name.includes(".backup-") ||
    name.includes(".incoming-")
  );
};

const findSuspiciousResidue = ({
  allKeys,
  activeSteps,
  activeSessions,
  filesRoot,
}: {
  allKeys: string[];
  activeSteps: Parameters<typeof buildTrackedStorageKeys>[0];
  activeSessions: ActiveUploadSession[];
  filesRoot: string;
}) => {
  const tracked = buildTrackedStorageKeys(activeSteps);
  return allKeys.filter(
    (key) =>
      !isStorageKeyTracked(key, tracked.exact, tracked.prefixes) &&
      !isActiveUploadPath(key, activeSessions, filesRoot) &&
      looksLikeLegacyResidue(key),
  );
};

const groupResidueByOwner = (
  suspicious: string[],
  ownerByStorageId: Map<string, string>,
) => {
  const residueByOwner = new Map<string, string[]>();
  const unknown: string[] = [];
  for (const key of suspicious) {
    const [namespace, storageId] = key.split("/");
    const ownerUserId =
      (namespace === "files" || namespace === ".trash") && storageId
        ? ownerByStorageId.get(storageId)
        : undefined;
    if (!ownerUserId) {
      unknown.push(key);
      continue;
    }
    residueByOwner.set(ownerUserId, [
      ...(residueByOwner.get(ownerUserId) ?? []),
      key,
    ]);
  }
  return { residueByOwner, unknown };
};

const recordOwnerResidue = async (residueByOwner: Map<string, string[]>) => {
  for (const [ownerUserId, residueKeys] of residueByOwner) {
    await createLegacyRecoveryRequiredMutation({
      ownerUserId,
      residueKeys,
      reason:
        "Legacy storage residue could not be assigned a safe outcome during cutover.",
    });
  }
};

const recordUnknownResidue = async ({
  unknown,
  owners,
}: {
  unknown: string[];
  owners: { id: string }[];
}) => {
  if (unknown.length === 0) return true;
  const attributionOwner = owners[0];
  if (attributionOwner) {
    await createLegacyRecoveryRequiredMutation({
      ownerUserId: attributionOwner.id,
      residueKeys: unknown,
      resourceKeys: ["storage:global-recovery"],
      reason:
        "Legacy storage residue has unknown ownership and requires operator recovery.",
    });
  }
  console.error(
    "[worker] Storage cutover found residue with unknown ownership; writes remain disabled.",
    { count: unknown.length },
  );
  return false;
};

const classifyLegacyResidue = async (storagePaths: WorkerStoragePaths) => {
  const db = getDb();
  const [allKeys, activeSteps, activeSessions] = await Promise.all([
    walkFiles(storagePaths.filesRoot),
    db
      .selectFrom("StorageMutationStep")
      .innerJoin(
        "StorageMutation",
        "StorageMutation.id",
        "StorageMutationStep.mutationId",
      )
      .select(["action", "expectedNodeType", "sourceKey", "targetKey"])
      .where("StorageMutation.status", "in", [
        "preparing",
        "prepared",
        "running",
        "retrying",
        "metadata_committed",
        "finalizing",
        "recovery_required",
      ])
      .execute(),
    db
      .selectFrom("UploadSession")
      .select("tmpPath")
      .where("stagingReleasedAt", "is", null)
      .where("status", "in", ["receiving", "committing"])
      .execute(),
  ]);
  const suspicious = findSuspiciousResidue({
    allKeys,
    activeSteps,
    activeSessions,
    filesRoot: storagePaths.filesRoot,
  });
  if (suspicious.length === 0) return true;
  const owners = await db
    .selectFrom("User")
    .select(["id", "storageId"])
    .execute();
  const { residueByOwner, unknown } = groupResidueByOwner(
    suspicious,
    new Map(owners.map((owner) => [owner.storageId, owner.id])),
  );
  await recordOwnerResidue(residueByOwner);
  return recordUnknownResidue({ unknown, owners });
};

type FolderRow = {
  id: string;
  ownerUserId: string;
  parentId: string | null;
  name: string;
  isFilesRoot: boolean;
  deletedAt: Date | null;
  trashEntryId: string | null;
  storageId: string;
};

const legacyFolderStorageRoot = (
  folder: FolderRow,
  folders: Map<string, FolderRow>,
) => {
  const names: string[] = [];
  let current: FolderRow | undefined = folder;
  const seen = new Set<string>();
  while (current && !current.isFilesRoot && !seen.has(current.id)) {
    seen.add(current.id);
    names.unshift(current.name);
    current = current.parentId ? folders.get(current.parentId) : undefined;
  }
  return path.posix.join(".trash", folder.storageId, ...names);
};

const isDeletedFolderRoot = (
  folder: FolderRow,
  folders: Map<string, FolderRow>,
) => {
  if (!folder.deletedAt || folder.trashEntryId) return false;
  const parent = folder.parentId ? folders.get(folder.parentId) : null;
  return (
    !parent?.deletedAt ||
    parent.deletedAt.getTime() !== folder.deletedAt.getTime()
  );
};

const collectLegacyTrashFolderIds = (root: FolderRow, folders: FolderRow[]) => {
  const memberIds = new Set([root.id]);
  const queue = [root.id];
  while (queue.length > 0) {
    const parentId = queue.shift()!;
    for (const child of folders) {
      if (
        child.parentId === parentId &&
        child.deletedAt?.getTime() === root.deletedAt?.getTime() &&
        !child.trashEntryId
      ) {
        memberIds.add(child.id);
        queue.push(child.id);
      }
    }
  }
  return [...memberIds];
};

const backfillLegacyFolderTrash = async (
  tx: Db,
  root: FolderRow,
  folders: FolderRow[],
  folderMap: Map<string, FolderRow>,
) => {
  const trashEntry = await tx
    .insertInto("TrashEntry")
    .values({
      ownerUserId: root.ownerUserId,
      rootKind: "folder",
      rootEntityId: root.id,
      deletedAt: root.deletedAt!,
      storageRootKey: legacyFolderStorageRoot(root, folderMap),
      layoutVersion: "legacy",
    })
    .returningAll()
    .executeTakeFirstOrThrow();
  const memberIds = collectLegacyTrashFolderIds(root, folders);
  await tx
    .updateTable("Folder")
    .set({ trashEntryId: trashEntry.id })
    .where("id", "in", memberIds)
    .where("trashEntryId", "is", null)
    .execute();
  await tx
    .updateTable("File")
    .set({ trashEntryId: trashEntry.id })
    .where("folderId", "in", memberIds)
    .where("deletedAt", "=", root.deletedAt)
    .where("trashEntryId", "is", null)
    .execute();
};

const backfillLegacyStandaloneFiles = async (tx: Db) => {
  const standaloneFiles = await tx
    .selectFrom("File")
    .select(["id", "ownerUserId", "deletedAt", "storageKey"])
    .where("deletedAt", "is not", null)
    .where("trashEntryId", "is", null)
    .execute();
  for (const file of standaloneFiles) {
    const entry = await tx
      .insertInto("TrashEntry")
      .values({
        ownerUserId: file.ownerUserId,
        rootKind: "file",
        rootEntityId: file.id,
        deletedAt: file.deletedAt!,
        storageRootKey: file.storageKey,
        layoutVersion: "legacy",
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    await tx
      .updateTable("File")
      .set({ trashEntryId: entry.id })
      .where("id", "=", file.id)
      .returning("id")
      .executeTakeFirstOrThrow();
  }
};

const backfillLegacyTrash = async (tx: Db) => {
  await sql`SELECT pg_advisory_xact_lock(hashtext('staaash:storage-protocol-cutover'))`.execute(
    tx,
  );
  const folders = await tx
    .selectFrom("Folder")
    .innerJoin("User", "User.id", "Folder.ownerUserId")
    .select([
      "Folder.id",
      "Folder.ownerUserId",
      "Folder.parentId",
      "Folder.name",
      "Folder.isFilesRoot",
      "Folder.deletedAt",
      "Folder.trashEntryId",
      "User.storageId",
    ])
    .execute();
  const folderMap = new Map(folders.map((folder) => [folder.id, folder]));
  for (const root of folders.filter((folder) =>
    isDeletedFolderRoot(folder, folderMap),
  )) {
    await backfillLegacyFolderTrash(tx, root, folders, folderMap);
  }
  await backfillLegacyStandaloneFiles(tx);
};

export const initializeStorageProtocol = async ({
  storagePaths,
}: {
  storagePaths: WorkerStoragePaths;
}) => {
  const db = getDb();
  const instance = await db
    .selectFrom("Instance")
    .select("storageProtocolVersion")
    .where("id", "=", "singleton")
    .executeTakeFirst();
  if (!instance) {
    console.info(
      "[worker] Storage protocol cutover waiting for instance setup.",
    );
    return;
  }
  if (instance.storageProtocolVersion === STORAGE_PROTOCOL_VERSION) {
    return;
  }

  await assertStorageFilesystemSupported(storagePaths.filesRoot);

  await db.transaction().execute(backfillLegacyTrash);

  // Old runtimes are stopped by upgrade procedure before worker v2 starts.
  // Legacy lock files have no durable owner and are obsolete under protocol v2.
  const staleLockRoot = path.resolve(storagePaths.tmpRoot, "locks");
  if (
    staleLockRoot !== storagePaths.tmpRoot &&
    staleLockRoot.startsWith(`${path.resolve(storagePaths.tmpRoot)}${path.sep}`)
  ) {
    await rm(staleLockRoot, { recursive: true, force: true });
  }
};

export const finalizeStorageProtocol = async ({
  storagePaths,
}: {
  storagePaths: WorkerStoragePaths;
}) => {
  const db = getDb();
  const instance = await db
    .selectFrom("Instance")
    .select("storageProtocolVersion")
    .where("id", "=", "singleton")
    .executeTakeFirst();
  if (
    !instance ||
    instance.storageProtocolVersion === STORAGE_PROTOCOL_VERSION
  ) {
    return;
  }
  const unfinished = Number(
    (
      await db
        .selectFrom("StorageMutation")
        .select((eb) => eb.fn.countAll().as("count"))
        .where("status", "in", [
          "preparing",
          "prepared",
          "running",
          "metadata_committed",
          "finalizing",
          "retrying",
        ])
        .executeTakeFirstOrThrow()
    ).count,
  );
  if (unfinished > 0) {
    console.info("[worker] Storage protocol cutover waiting for recovery.", {
      unfinished,
    });
    return;
  }
  if (!(await classifyLegacyResidue(storagePaths))) {
    return;
  }
  await handleRestoreReconciliation(
    {
      id: "storage-protocol-cutover-reconciliation",
      payloadJson: {},
    } as never,
    storagePaths,
    getPrisma() as never,
  );
  const [files, derivatives, archives, steps] = await Promise.all([
    db.selectFrom("File").select(["id", "storageKey"]).execute(),
    db
      .selectFrom("MediaDerivative")
      .select("storageKey")
      .where("storageKey", "is not", null)
      .execute(),
    db
      .selectFrom("ZipArchive")
      .select("storageKey")
      .where("storageKey", "is not", null)
      .execute(),
    db
      .selectFrom("StorageMutationStep")
      .innerJoin(
        "StorageMutation",
        "StorageMutation.id",
        "StorageMutationStep.mutationId",
      )
      .select(["sourceKey", "targetKey"])
      .where("StorageMutation.status", "in", [
        "prepared",
        "running",
        "retrying",
        "metadata_committed",
        "finalizing",
        "recovery_required",
      ])
      .execute(),
  ]);
  const cutoverIssues = await collectRestoreReconciliationIssues({
    filesRoot: storagePaths.filesRoot,
    fileRecords: files,
    additionalKnownStorageKeys: [
      ...derivatives.flatMap((row) => row.storageKey ?? []),
      ...archives.flatMap((row) => row.storageKey ?? []),
      ...steps.flatMap((step) =>
        [step.sourceKey, step.targetKey].filter(
          (key): key is string => typeof key === "string",
        ),
      ),
    ],
  });
  if (
    cutoverIssues.missingOriginals.length > 0 ||
    cutoverIssues.orphanedStorageKeys.length > 0
  ) {
    console.warn("[worker] Storage cutover reconciliation reported issues.", {
      missingOriginals: cutoverIssues.missingOriginals.length,
      unexplainedOrphans: cutoverIssues.orphanedStorageKeys.length,
    });
  }
  await db
    .updateTable("Instance")
    .set({ storageProtocolVersion: STORAGE_PROTOCOL_VERSION })
    .where("id", "=", "singleton")
    .returning("id")
    .executeTakeFirstOrThrow();
};

export const isStorageProtocolReady = async () =>
  (
    await getDb()
      .selectFrom("Instance")
      .select("storageProtocolVersion")
      .where("id", "=", "singleton")
      .executeTakeFirst()
  )?.storageProtocolVersion === STORAGE_PROTOCOL_VERSION;
