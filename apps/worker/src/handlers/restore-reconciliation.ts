import path from "node:path";
import { lstat, readdir } from "node:fs/promises";

import { LOCKED_FOLDER_NAME } from "@staaash/config/file-names";
import { type Db, getDb, sql } from "@staaash/db/client";
import {
  completeRestoreReconciliationRun,
  ensureRestoreReconciliationRun,
  markRestoreReconciliationRunRunning,
  verifyCommittedStorageUsage,
  rebuildFolderSizeTotals,
  type RestoreReconciliationIssueDetails,
} from "@staaash/db/reconciliation";
import type { BackgroundJobRecord } from "@staaash/db/jobs";

import type { WorkerStoragePaths } from "../storage-maintenance.js";
import {
  buildTrackedStorageKeys,
  isStorageKeyTracked,
} from "../storage-key-tracking.js";
import { requireFiles } from "../files-folder.js";
import { recoverPendingDeletes } from "../storage-maintenance.js";
import { recoverStorageMutations } from "./storage-mutation-recovery.js";
import {
  calculateStorageFileChecksum,
  requireStorageRegularFile,
  StorageMutationAmbiguityError,
} from "@staaash/db/storage-mutation-executor";

type ReconciliationFileRecord = {
  id: string;
  storageKey: string;
  contentChecksum?: string | null;
  storageRevision?: number;
  locked?: boolean;
};

type ReconciliationVersionRecord = ReconciliationFileRecord & {
  fileId: string;
};

const toStorageKey = (filesRoot: string, absolutePath: string) =>
  path.relative(filesRoot, absolutePath).split(path.sep).join(path.posix.sep);

// Owners see the area and the item's own name, except inside Locked.
const safeStorageLabel = (storageKey: string, locked = false) => {
  const parts = storageKey.split("/");
  if (locked || parts.includes(LOCKED_FOLDER_NAME)) {
    return `${parts[0]}/…/Locked item`;
  }
  return parts.length <= 2 ? storageKey : `${parts[0]}/…/${parts.at(-1)}`;
};

const readTriggeredByUserId = (payloadJson: unknown) => {
  if (!payloadJson || typeof payloadJson !== "object") {
    return null;
  }

  const triggeredByUserId = (payloadJson as { triggeredByUserId?: unknown })
    .triggeredByUserId;

  return typeof triggeredByUserId === "string" ? triggeredByUserId : null;
};

const walkCommittedStorageTree = async (
  absoluteRoot: string,
  filesRoot: string,
): Promise<string[]> => {
  try {
    const entries = await readdir(absoluteRoot, {
      withFileTypes: true,
    });
    const storageKeys: string[] = [];

    for (const entry of entries) {
      const absolutePath = path.join(absoluteRoot, entry.name);

      if (entry.isDirectory()) {
        storageKeys.push(
          ...(await walkCommittedStorageTree(absolutePath, filesRoot)),
        );
        continue;
      }

      // Symlinks and special nodes are never traversed, but must remain
      // visible to orphan/unsafe reporting instead of disappearing.
      storageKeys.push(toStorageKey(filesRoot, absolutePath));
    }

    return storageKeys;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return [];
    }

    throw error;
  }
};

const ignoreGone =
  <T>(value: T) =>
  (error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return value;
    throw error;
  };

const LIVE_MS = 60_000;

/**
 * Temporary files someone writes right now and the database does not know:
 * storage probes, and small uploads, which get a row once they are complete.
 */
const collectLiveTempKeys = async (filesRoot: string) => {
  const live = async (folder: string, isOurs: (name: string) => boolean) => {
    const root = path.join(filesRoot, "tmp", folder);
    const entries = await readdir(root, { withFileTypes: true }).catch(
      ignoreGone([]),
    );
    const keys = await Promise.all(
      entries
        .filter((entry) => entry.isFile() && isOurs(entry.name))
        .map(async ({ name }) => {
          const file = path.join(root, name);
          const info = await lstat(file).catch(ignoreGone(null));
          return info && Date.now() - info.mtimeMs <= LIVE_MS
            ? [toStorageKey(filesRoot, file)]
            : [];
        }),
    );
    return keys.flat();
  };
  return [
    ...(await live("capability", (name) => name.startsWith("probe-"))),
    ...(await live("", (name) => name.endsWith(".upload"))),
  ];
};

type FoundIssues = {
  missing: ReconciliationFileRecord[];
  mismatched: ReconciliationFileRecord[];
  orphans: string[];
  /** Older versions whose bytes are gone or differ. */
  versions: ReconciliationVersionRecord[];
};

const collectOriginalIntegrityIssues = async <
  T extends ReconciliationFileRecord,
>(
  fileRecords: T[],
  filesRoot: string,
  ignoredFileIds = new Set<string>(),
) => {
  const missing: T[] = [];
  const mismatched: T[] = [];

  for (const file of fileRecords) {
    if (ignoredFileIds.has(file.id)) continue;
    try {
      if (!file.contentChecksum) {
        await requireStorageRegularFile(filesRoot, file.storageKey);
        continue;
      }
      const checksum = await calculateStorageFileChecksum(
        filesRoot,
        file.storageKey,
      );
      if (checksum !== file.contentChecksum) mismatched.push(file);
    } catch (error) {
      if (!(error instanceof StorageMutationAmbiguityError)) throw error;
      missing.push(file);
    }
  }

  return { missing, mismatched };
};

const toFileIssue = (file: ReconciliationFileRecord) => ({
  fileId: file.id,
  storageKey: safeStorageLabel(file.storageKey, file.locked),
});

const findUntrackedStorageKeys = async ({
  filesRoot,
  knownStorageKeys,
  knownStoragePrefixes = new Set<string>(),
}: {
  filesRoot: string;
  knownStorageKeys: Set<string>;
  knownStoragePrefixes?: Set<string>;
}) => {
  const committedStorageKeys = [
    ...(await walkCommittedStorageTree(
      path.resolve(filesRoot, "files"),
      filesRoot,
    )),
    ...(await walkCommittedStorageTree(
      path.resolve(filesRoot, ".trash"),
      filesRoot,
    )),
    ...(await walkCommittedStorageTree(
      path.resolve(filesRoot, "derivatives"),
      filesRoot,
    )),
    ...(await walkCommittedStorageTree(
      path.resolve(filesRoot, "archives"),
      filesRoot,
    )),
    ...(await walkCommittedStorageTree(
      path.resolve(filesRoot, "versions"),
      filesRoot,
    )),
    ...(await walkCommittedStorageTree(
      path.resolve(filesRoot, "tmp"),
      filesRoot,
    )),
  ];

  return committedStorageKeys.filter(
    (storageKey) =>
      !isStorageKeyTracked(storageKey, knownStorageKeys, knownStoragePrefixes),
  );
};

const findReconciliationIssues = async ({
  filesRoot,
  fileRecords,
  versionRecords = [],
  additionalKnownStorageKeys = [],
  additionalKnownStoragePrefixes = [],
  unresolvedFileIds = [],
}: {
  filesRoot: string;
  fileRecords: ReconciliationFileRecord[];
  versionRecords?: ReconciliationVersionRecord[];
  additionalKnownStorageKeys?: string[];
  additionalKnownStoragePrefixes?: string[];
  unresolvedFileIds?: string[];
}): Promise<FoundIssues> => {
  const knownStorageKeys = new Set([
    ...fileRecords.map((file) => file.storageKey),
    ...versionRecords.map((version) => version.storageKey),
    ...additionalKnownStorageKeys,
  ]);
  const unresolved = new Set(unresolvedFileIds);
  const [{ missing, mismatched }, versionIssues, orphans] = await Promise.all([
    collectOriginalIntegrityIssues(fileRecords, filesRoot, unresolved),
    collectOriginalIntegrityIssues(versionRecords, filesRoot, unresolved),
    findUntrackedStorageKeys({
      filesRoot,
      knownStorageKeys,
      knownStoragePrefixes: new Set(additionalKnownStoragePrefixes),
    }),
  ]);
  return {
    missing,
    mismatched,
    orphans,
    versions: [...versionIssues.missing, ...versionIssues.mismatched],
  };
};

const toIssueDetails = ({
  missing,
  mismatched,
  orphans,
  versions,
}: FoundIssues): RestoreReconciliationIssueDetails => ({
  missingOriginals: missing.map(toFileIssue),
  orphanedStorageKeys: orphans.map((storageKey) =>
    safeStorageLabel(storageKey),
  ),
  ...(mismatched.length > 0
    ? { checksumMismatches: mismatched.map(toFileIssue) }
    : {}),
  ...(versions.length > 0
    ? {
        damagedVersions: versions.map((version) => ({
          fileId: version.fileId,
          versionId: version.id,
          storageKey: safeStorageLabel(version.storageKey),
        })),
      }
    : {}),
});

export const collectRestoreReconciliationIssues = async (
  input: Parameters<typeof findReconciliationIssues>[0],
): Promise<RestoreReconciliationIssueDetails> =>
  toIssueDetails(await findReconciliationIssues(input));

const markReconciledStorageStatus = async ({
  client,
  fileRecords,
  missingOriginals,
  checksumMismatches = [],
  unresolvedFileIds = [],
  checkedAt,
}: {
  client: Db;
  fileRecords: ReconciliationFileRecord[];
  missingOriginals: RestoreReconciliationIssueDetails["missingOriginals"];
  checksumMismatches?: NonNullable<
    RestoreReconciliationIssueDetails["checksumMismatches"]
  >;
  unresolvedFileIds?: string[];
  checkedAt: Date;
}) => {
  const missingIds = new Set([
    ...missingOriginals.map((missingOriginal) => missingOriginal.fileId),
    ...checksumMismatches.map((mismatch) => mismatch.fileId),
  ]);
  const availableIds = fileRecords
    .filter(
      (file) =>
        !missingIds.has(file.id) && !unresolvedFileIds.includes(file.id),
    )
    .map((file) => file.id);
  const missingFileIds = [...missingIds];

  if (availableIds.length > 0) {
    await client
      .updateTable("File")
      .set({
        storageStatus: "available",
        storageCheckedAt: checkedAt,
        storageMissingAt: null,
      })
      .where("id", "in", availableIds)
      .execute();
  }

  if (missingFileIds.length > 0) {
    await client
      .updateTable("File")
      .set({
        storageStatus: "missing",
        storageCheckedAt: checkedAt,
        storageMissingAt: checkedAt,
      })
      .where("id", "in", missingFileIds)
      .execute();
  }
};

const ensureReconciliationRun = async (
  job: BackgroundJobRecord,
  triggeredByUserId: string | null,
) => {
  await ensureRestoreReconciliationRun({
    triggeredByUserId,
    backgroundJobId: job.id,
  });
  await markRestoreReconciliationRunRunning({ backgroundJobId: job.id });
};

const PREPARED_MUTATION_STATUSES = [
  "prepared",
  "running",
  "retrying",
  "metadata_committed",
  "finalizing",
  "recovery_required",
] as const;

// Reads in-progress work before the rows it turns into, so work that finishes
// between the two reads already shows in the rows.
// fallow-ignore-next-line complexity
const loadReconciliationContext = async (client: Db, filesRoot: string) => {
  const [
    mutationSteps,
    recoveryRequired,
    mutationFiles,
    activeUploadSessions,
    activeGeneratedJobs,
    liveTempKeys,
  ] = await Promise.all([
    client
      .selectFrom("StorageMutationStep as step")
      .innerJoin(
        "StorageMutation as mutation",
        "mutation.id",
        "step.mutationId",
      )
      .select([
        "step.action",
        "step.expectedNodeType",
        "step.sourceKey",
        "step.targetKey",
      ])
      .where("mutation.status", "in", PREPARED_MUTATION_STATUSES)
      .execute(),
    client
      .selectFrom("StorageMutation")
      .select(["id", "kind", "ownerUserId"])
      .where("status", "=", "recovery_required")
      .execute(),
    client
      .selectFrom("StorageMutationEntity as entity")
      .innerJoin(
        "StorageMutation as mutation",
        "mutation.id",
        "entity.mutationId",
      )
      .select("entity.entityId")
      .where("entity.entityType", "in", ["file", "version"])
      .where("mutation.status", "in", [
        "preparing",
        ...PREPARED_MUTATION_STATUSES,
      ])
      .execute(),
    client
      .selectFrom("UploadSession")
      .select("tmpPath")
      .where("stagingReleasedAt", "is", null)
      .where("status", "in", [
        "allocating",
        "created",
        "receiving",
        "committing",
      ])
      .execute(),
    client
      .selectFrom("BackgroundJob")
      .select(["kind", "dedupeKey"])
      .where("kind", "in", [
        "media.derivative.generate",
        "zip.archive.generate",
      ])
      .where("status", "in", ["queued", "running"])
      .execute(),
    collectLiveTempKeys(filesRoot),
  ]);
  const [fileRecords, versionRecords, derivatives, archives] =
    await Promise.all([
      client
        .selectFrom("File")
        .leftJoin("Folder", "Folder.id", "File.folderId")
        .leftJoin("TrashEntry", "TrashEntry.id", "File.trashEntryId")
        .select([
          "File.id",
          "File.storageKey",
          "File.contentChecksum",
          "File.storageRevision",
          sql<boolean>`coalesce("Folder"."locked" OR "TrashEntry"."locked", false)`.as(
            "locked",
          ),
        ])
        .execute(),
      client
        .selectFrom("FileVersion")
        .select([
          "id",
          "fileId",
          "storageKey",
          "contentChecksum",
          "storageRevision",
        ])
        .execute(),
      client
        .selectFrom("MediaDerivative")
        .select(["id", "fileId", "kind", "profile", "storageKey"])
        .execute(),
      client
        .selectFrom("ZipArchive")
        .select("storageKey")
        .where("storageKey", "is not", null)
        .execute(),
    ]);
  return {
    fileRecords,
    versionRecords,
    derivatives,
    archives,
    mutationSteps,
    recoveryRequired,
    mutationFiles,
    activeUploadSessions,
    activeGeneratedJobs,
    liveTempKeys,
  };
};

type DerivativeContext = Awaited<
  ReturnType<typeof loadReconciliationContext>
>["derivatives"];
type GeneratedJobContext = Awaited<
  ReturnType<typeof loadReconciliationContext>
>["activeGeneratedJobs"];

const activeUploadStorageKeys = (
  filesRoot: string,
  sessions: Array<{ tmpPath: string }>,
) =>
  sessions.flatMap((session) => {
    const relative = path.relative(filesRoot, session.tmpPath);
    return relative && !relative.startsWith("..") && !path.isAbsolute(relative)
      ? [relative.split(path.sep).join(path.posix.sep)]
      : [];
  });

const generatedJobStorageKeys = (
  jobs: GeneratedJobContext,
  derivatives: DerivativeContext,
) =>
  jobs.flatMap((job) => {
    const key = job.dedupeKey;
    if (!key) return [];
    if (key.startsWith("zip.archive.generate:")) {
      return [
        `tmp/archives/${key.slice("zip.archive.generate:".length)}.zip.tmp`,
      ];
    }
    if (!key.startsWith("media.derivative.generate:")) return [];
    const derivative = derivatives.find(
      (item) =>
        key ===
        `media.derivative.generate:${item.fileId}:${item.kind}:${item.profile}`,
    );
    return derivative
      ? [
          `tmp/derivatives/${derivative.id}.jpg.tmp`,
          `tmp/derivatives/${derivative.id}.mp4.tmp`,
        ]
      : [];
  });

const buildAdditionalKnownStorageKeys = ({
  storagePaths,
  context,
  mutationTrackedStorageKeys,
}: {
  storagePaths: WorkerStoragePaths;
  context: Awaited<ReturnType<typeof loadReconciliationContext>>;
  mutationTrackedStorageKeys: string[];
}) => [
  toStorageKey(storagePaths.filesRoot, storagePaths.heartbeatPath),
  ...context.derivatives.flatMap((row) => row.storageKey ?? []),
  ...context.archives.flatMap((row) => row.storageKey ?? []),
  ...mutationTrackedStorageKeys,
  ...activeUploadStorageKeys(
    storagePaths.filesRoot,
    context.activeUploadSessions,
  ),
  ...context.liveTempKeys,
  ...generatedJobStorageKeys(context.activeGeneratedJobs, context.derivatives),
];

/**
 * Keeps only the issues a fresh read still explains. The journal is active
 * while it moves a file and bumps storageRevision when it commits, so a file
 * moved before the disk check shows one of those signs here. A file that is
 * really gone shows neither and stays reported. An orphan must also still be
 * on disk, since temp files of work that started and ended mid-check are gone.
 */
const confirmIssues = async (
  found: FoundIssues,
  current: Awaited<ReturnType<typeof loadReconciliationContext>>,
  storagePaths: WorkerStoragePaths,
) => {
  const rows = new Map(current.fileRecords.map((file) => [file.id, file]));
  const busy = new Set(current.mutationFiles.map((row) => row.entityId));
  const tracked = buildTrackedStorageKeys(current.mutationSteps);
  const unchanged = (file: ReconciliationFileRecord) => {
    const row = rows.get(file.id);
    return (
      row?.storageKey === file.storageKey &&
      row.storageRevision === file.storageRevision &&
      !busy.has(file.id) &&
      !isStorageKeyTracked(file.storageKey, tracked.exact, tracked.prefixes)
    );
  };
  const known = new Set([
    ...current.fileRecords.map((file) => file.storageKey),
    ...current.versionRecords.map((version) => version.storageKey),
    ...buildAdditionalKnownStorageKeys({
      storagePaths,
      context: current,
      mutationTrackedStorageKeys: [...tracked.exact],
    }),
  ]);
  const untracked = found.orphans.filter(
    (key) => !isStorageKeyTracked(key, known, tracked.prefixes),
  );
  const present = await Promise.all(
    untracked.map((key) =>
      lstat(path.join(storagePaths.filesRoot, key)).then(
        () => true,
        (error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT") return false;
          throw error;
        },
      ),
    ),
  );
  const versionRows = new Map(
    current.versionRecords.map((version) => [version.id, version]),
  );
  const versionUnchanged = (version: ReconciliationFileRecord) => {
    const row = versionRows.get(version.id);
    return (
      row?.storageKey === version.storageKey &&
      row.storageRevision === version.storageRevision &&
      !busy.has(version.id)
    );
  };
  return {
    confirmed: {
      missing: found.missing.filter(unchanged),
      mismatched: found.mismatched.filter(unchanged),
      orphans: untracked.filter((_, index) => present[index]),
      versions: found.versions.filter(versionUnchanged),
    },
    changedFileIds: [...found.missing, ...found.mismatched]
      .filter((file) => !unchanged(file))
      .map((file) => file.id),
  };
};

/**
 * Runs the manual restore-reconciliation audit.
 *
 * The worker checks DB-tracked originals for missing blobs and scans the
 * committed storage namespaces for files that do not map back to metadata.
 * Transitional namespaces are scanned too; journal-owned paths are classified
 * separately from unexplained residue.
 */
export const handleRestoreReconciliation = async (
  job: BackgroundJobRecord,
  storagePaths: WorkerStoragePaths,
  // The storage cutover has settled everything itself by the time it checks.
  {
    client = getDb(),
    recoverFirst = true,
  }: { client?: Db; recoverFirst?: boolean } = {},
): Promise<void> => {
  if (recoverFirst) {
    await verifyCommittedStorageUsage();
    await rebuildFolderSizeTotals();
    await recoverPendingDeletes({
      filesRoot: storagePaths.filesRoot,
      pendingDeleteRoot: storagePaths.pendingDeleteRoot,
    });
    await recoverStorageMutations({ storagePaths });
  }
  const triggeredByUserId = readTriggeredByUserId(job.payloadJson);
  await ensureReconciliationRun(job, triggeredByUserId);
  const context = await loadReconciliationContext(
    client,
    storagePaths.filesRoot,
  );
  const mutationTracked = buildTrackedStorageKeys(context.mutationSteps);
  const mutationTrackedStorageKeys = [...mutationTracked.exact];
  const found = await findReconciliationIssues({
    filesRoot: storagePaths.filesRoot,
    fileRecords: context.fileRecords,
    versionRecords: context.versionRecords,
    additionalKnownStorageKeys: buildAdditionalKnownStorageKeys({
      storagePaths,
      context,
      mutationTrackedStorageKeys,
    }),
    additionalKnownStoragePrefixes: [...mutationTracked.prefixes],
    unresolvedFileIds: context.mutationFiles.map((row) => row.entityId),
  });
  // Renames, moves, and uploads keep running while the disk is read.
  const { confirmed, changedFileIds } = await confirmIssues(
    found,
    await loadReconciliationContext(client, storagePaths.filesRoot),
    storagePaths,
  );
  const details = toIssueDetails(confirmed);
  details.mutationTrackedStorageKeys = mutationTrackedStorageKeys.map(
    (storageKey) => safeStorageLabel(storageKey),
  );
  details.recoveryRequiredMutations = context.recoveryRequired.map(
    ({ id, kind }) => ({ id, kind }),
  );
  if (details.missingOriginals.length)
    await requireFiles(storagePaths.filesRoot);
  const checkedAt = new Date();

  await markReconciledStorageStatus({
    client,
    fileRecords: context.fileRecords,
    missingOriginals: details.missingOriginals,
    checksumMismatches: details.checksumMismatches,
    unresolvedFileIds: [
      ...context.mutationFiles.map((row) => row.entityId),
      ...changedFileIds,
    ],
    checkedAt,
  });

  await completeRestoreReconciliationRun({
    backgroundJobId: job.id,
    details,
  });
};
