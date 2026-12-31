import { createHash, randomUUID } from "node:crypto";
import {
  link,
  lstat,
  mkdir,
  open,
  readdir,
  realpath,
  rename,
  rm,
  rmdir,
  statfs,
  unlink,
  type FileHandle,
} from "node:fs/promises";
import type { BigIntStats } from "node:fs";
import path from "node:path";

import { type Db, getDb, type JsonValue, sql } from "./client";
import { type FolderTreeChange, folderTreeOf } from "./folder-tree-change";
import {
  abortStorageMutation,
  applyStorageMutationBulkMetadata,
  beginStorageMutationFinalization,
  claimStorageMutation,
  claimStorageMutationFinalization,
  commitStorageMutationMetadata,
  committedChangeFeedEntities,
  completeStorageMutation,
  findStorageMutation,
  forgetAppliedStorageMutationSteps,
  markStorageMutationStepsApplied,
  markStorageMutationStepFailed,
  renewStorageMutationLease,
  requireStorageMutationRecovery,
  retryStorageMutation,
  STORAGE_MUTATION_RENEW_MS,
  StorageMutationConflictError,
  StorageMutationFenceError,
  StorageMutationIntentError,
  StorageMutationRejectedError,
  type StorageMutationRecord,
  storageReviewOutcomeOf,
  USER_STORAGE_MUTATION_KINDS,
} from "./storage-mutations";

export class StorageMutationAmbiguityError extends Error {
  readonly code = "STORAGE_RECOVERY_REQUIRED";

  constructor(message: string) {
    super(message);
    this.name = "StorageMutationAmbiguityError";
  }
}

/**
 * A rename source that no longer matches its captured fingerprint. The check
 * runs before the rename, so the node is still where the plan found it.
 */
class StorageMutationStaleCaptureError extends StorageMutationAmbiguityError {}

export class StorageFilesystemUnsupportedError extends Error {
  readonly code = "STORAGE_FILESYSTEM_UNSUPPORTED";
  readonly status = 503;

  constructor(message: string) {
    super(message);
    this.name = "StorageFilesystemUnsupportedError";
  }
}

const normalizeStorageKey = (storageKey: string) => {
  if (
    !storageKey ||
    storageKey.includes("\\") ||
    path.posix.isAbsolute(storageKey)
  ) {
    throw new StorageMutationAmbiguityError("Invalid mutation storage key.");
  }
  const normalized = path.posix.normalize(storageKey);
  if (
    normalized === "." ||
    normalized === ".." ||
    normalized.startsWith("../")
  ) {
    throw new StorageMutationAmbiguityError(
      "Mutation storage key escapes storage root.",
    );
  }
  return normalized;
};

export const resolveMutationStoragePath = (
  filesRoot: string,
  storageKey: string,
) => {
  const root = path.resolve(filesRoot);
  const resolved = path.resolve(
    root,
    ...normalizeStorageKey(storageKey).split("/"),
  );
  const relative = path.relative(root, resolved);
  if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) {
    throw new StorageMutationAmbiguityError(
      "Mutation storage key escapes storage root.",
    );
  }
  return resolved;
};

const assertSafeStorageAncestors = async (
  filesRoot: string,
  candidate: string,
) => {
  const resolvedRoot = path.resolve(filesRoot);
  const relative = path.relative(resolvedRoot, candidate);
  let current = resolvedRoot;
  const rootRealPath = await realpath(resolvedRoot);
  for (const segment of relative.split(path.sep).slice(0, -1)) {
    current = path.resolve(current, segment);
    const state = await pathState(current);
    if (!state.exists) break;
    const info = await lstat(current);
    if (info.isSymbolicLink() || !info.isDirectory()) {
      throw new StorageMutationAmbiguityError(
        "Mutation path has unsafe non-directory ancestor.",
      );
    }
    const currentRealPath = await realpath(current);
    const realRelative = path.relative(rootRealPath, currentRealPath);
    if (realRelative.startsWith("..") || path.isAbsolute(realRelative)) {
      throw new StorageMutationAmbiguityError(
        "Mutation path ancestor resolves outside storage root.",
      );
    }
  }
};

const pathState = async (candidate: string) => {
  try {
    const value = await lstat(candidate);
    return {
      exists: true as const,
      type: value.isFile()
        ? ("file" as const)
        : value.isDirectory()
          ? ("directory" as const)
          : ("other" as const),
      size: BigInt(value.size),
    };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { exists: false as const };
    }
    throw error;
  }
};

export const computeFileSha256 = async (
  filePath: string,
  signal?: AbortSignal,
) => {
  const file = await open(filePath, "r");
  try {
    const hash = createHash("sha256");
    // Reuse the buffer, growing it only when a file fills the initial read.
    let buffer = Buffer.allocUnsafe(64 * 1024);
    while (true) {
      signal?.throwIfAborted();
      const { bytesRead } = await file.read(buffer, 0, buffer.length, null);
      if (bytesRead === 0) break;
      hash.update(buffer.subarray(0, bytesRead));
      if (bytesRead === buffer.length && buffer.length < 1024 * 1024) {
        buffer = Buffer.allocUnsafe(1024 * 1024);
      }
    }
    return hash.digest("hex");
  } finally {
    await file.close();
  }
};

const fileStatKey = (info: BigIntStats) =>
  `f1:${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;

// Reading a file again costs about 4 ms per MiB, so waiting out the settle
// time pays when the file is bigger than this many bytes per millisecond left.
const SETTLE_WAIT_PAYS_BYTES_PER_MS = 256n * 1024n;

// Linux stamps writes on these from its coarse clock, which ticks at least
// every 10 ms. Other filesystems may round to as much as 2 s.
const FINE_TIMESTAMP_FILESYSTEMS = new Set([
  0xef53, // ext2, ext3, ext4
  0x58465342, // XFS
  0x9123683e, // Btrfs
  0x2fc12fc1, // ZFS
  0x01021994, // tmpfs
]);
const FINE_TIMESTAMP_SETTLE_MS = 50;

const settleMsFor = async (filePath: string, info: BigIntStats) =>
  process.platform === "linux" &&
  // ext2, ext3, and ext4 with small inodes share ext4's type but keep whole
  // seconds, so the file's own timestamps must show finer steps.
  (info.mtimeNs % 1_000_000_000n !== 0n ||
    info.ctimeNs % 1_000_000_000n !== 0n) &&
  FINE_TIMESTAMP_FILESYSTEMS.has((await statfs(filePath)).type)
    ? FINE_TIMESTAMP_SETTLE_MS
    : TREE_STAT_SETTLE_MS;

/**
 * Hashes a file and, when nothing wrote to it in the settle time before the
 * read and nothing changed while it was read, also returns its lstat
 * fingerprint. A rename step that carries it skips reading the file again on
 * its first attempt. A write afterwards moves its change time, which no
 * program can set back; recovery reads every byte regardless.
 *
 * A caller that already hashed every byte, and knows nothing writes to the
 * file anymore, passes that checksum to skip the read.
 */
export const hashFileWithStat = async (
  filePath: string,
  hashedChecksum?: string,
) => {
  let before = await lstat(filePath, { bigint: true });
  const settleMs = await settleMsFor(filePath, before);
  // Rounded up: a wait cut short by part of a millisecond leaves it unsettled.
  const lastWriteMs = Number(
    ((before.mtimeNs > before.ctimeNs ? before.mtimeNs : before.ctimeNs) +
      999_999n) /
      1_000_000n,
  );
  const unsettledMs = lastWriteMs + settleMs - Date.now();
  if (
    unsettledMs > 0 &&
    before.size >= BigInt(unsettledMs) * SETTLE_WAIT_PAYS_BYTES_PER_MS
  ) {
    // Timers can fire up to a millisecond early.
    await new Promise((resolve) => setTimeout(resolve, unsettledMs + 1));
    before = await lstat(filePath, { bigint: true });
  }
  const settledBeforeNs = BigInt(Date.now() - settleMs) * 1_000_000n;
  const checksum = hashedChecksum ?? (await computeFileSha256(filePath));
  const after = hashedChecksum
    ? before
    : await lstat(filePath, { bigint: true });
  const settled =
    before.isFile() &&
    before.mtimeNs < settledBeforeNs &&
    before.ctimeNs < settledBeforeNs;
  return {
    checksum,
    fileStat:
      settled && fileStatKey(before) === fileStatKey(after)
        ? fileStatKey(after)
        : null,
  };
};

export const requireStorageRegularFile = async (
  filesRoot: string,
  storageKey: string,
) => {
  const candidate = resolveMutationStoragePath(filesRoot, storageKey);
  await assertSafeStorageAncestors(filesRoot, candidate);
  const state = await pathState(candidate);
  if (!state.exists || state.type !== "file") {
    throw new StorageMutationAmbiguityError(
      "Cannot fingerprint missing or non-file storage entry.",
    );
  }
  return candidate;
};

export const calculateStorageFileChecksum = async (
  filesRoot: string,
  storageKey: string,
) => {
  const candidate = await requireStorageRegularFile(filesRoot, storageKey);
  return computeFileSha256(candidate);
};

/** Everything below a folder, in name order. Links and special files are refused. */
const walkTree = async (
  treeRoot: string,
  onEntry: (entry: {
    isDirectory: boolean;
    relativeKey: string;
    entryPath: string;
  }) => Promise<void> | void,
) => {
  const visit = async (directoryPath: string, prefix: string) => {
    const entries = await readdir(directoryPath, { withFileTypes: true });
    entries.sort((left, right) =>
      left.name < right.name ? -1 : left.name > right.name ? 1 : 0,
    );
    for (const entry of entries) {
      const relativeKey = path.posix.join(prefix, entry.name);
      const entryPath = path.resolve(directoryPath, entry.name);
      if (entry.isSymbolicLink()) {
        throw new StorageMutationAmbiguityError(
          "Tree manifest contains symbolic link.",
        );
      }
      const isDirectory = entry.isDirectory();
      if (!isDirectory && !entry.isFile()) {
        throw new StorageMutationAmbiguityError(
          "Tree manifest contains unsupported node.",
        );
      }
      await onEntry({ isDirectory, relativeKey, entryPath });
      if (isDirectory) await visit(entryPath, relativeKey);
    }
  };
  await visit(treeRoot, "");
};

const readTreeManifestRecords = async (treeRoot: string) => {
  const records: string[] = [];
  await walkTree(treeRoot, async ({ isDirectory, relativeKey, entryPath }) => {
    records.push(
      isDirectory
        ? `D ${relativeKey}`
        : `F ${relativeKey} ${(await lstat(entryPath)).size} ${await computeFileSha256(entryPath)}`,
    );
  });
  return records;
};

const hashRecords = (records: string[]) => {
  const hash = createHash("sha256");
  for (const record of records) {
    hash.update(`${Buffer.byteLength(record)}:`).update(record);
  }
  return hash.digest("hex");
};

const hashTreeManifestRecords = (records: string[]) =>
  `v2:${hashRecords(records)}`;

export const EMPTY_TREE_MANIFEST_DIGEST = hashTreeManifestRecords([]);

export const calculateTreeManifestDigest = async (treeRoot: string) =>
  hashTreeManifestRecords(await readTreeManifestRecords(treeRoot));

// A v3 manifest pairs the content digest with a fingerprint of the same tree
// from lstat: names, sizes, inode numbers, and modification and change times.
// Writing a file moves its change time, which no program can set back, so a
// matching fingerprint shows the tree is as captured without reading every
// byte. Only a mutation's first attempt trusts it; recovery reads every byte.
type TreeStatEntry =
  | { kind: "directory"; relativeKey: string }
  | {
      kind: "file";
      relativeKey: string;
      sizeBytes: bigint;
      modifiedAtNs: bigint;
      record: string;
    };

// Filesystem timestamps advance in clock ticks (about 16 ms on NTFS, up to
// 2 s on FAT), so a same-size write in the same tick as the last write keeps
// every lstat field. A file written this recently is never fingerprinted; any
// later write to an older file moves its modification time.
const TREE_STAT_SETTLE_MS = 2_000;

const readTreeStatEntries = async (treeRoot: string) => {
  const entries: TreeStatEntry[] = [];
  await walkTree(treeRoot, async ({ isDirectory, relativeKey, entryPath }) => {
    if (isDirectory) {
      entries.push({ kind: "directory", relativeKey });
      return;
    }
    const info = await lstat(entryPath, { bigint: true });
    entries.push({
      kind: "file",
      relativeKey,
      sizeBytes: info.size,
      modifiedAtNs: info.mtimeNs,
      record: `F ${relativeKey} ${info.size} ${info.ino} ${info.mtimeNs} ${info.ctimeNs}`,
    });
  });
  return entries;
};

const hashTreeStatEntries = (entries: TreeStatEntry[]) =>
  hashRecords(
    entries.map((entry) =>
      entry.kind === "directory" ? `D ${entry.relativeKey}` : entry.record,
    ),
  );

/**
 * A fingerprint of the names in a tree. A folder deleted for good is checked by
 * name: its bytes go either way, so nobody needs to read them.
 */
export const calculateTreeNamesDigest = async (
  treeRoot: string,
  onName?: (relativeKey: string, isDirectory: boolean) => void,
) => {
  const records: string[] = [];
  await walkTree(treeRoot, ({ isDirectory, relativeKey }) => {
    onName?.(relativeKey, isDirectory);
    records.push(`${isDirectory ? "D" : "F"} ${relativeKey}`);
  });
  return `names:${hashRecords(records)}`;
};

const treeManifestMatches = async (
  treeRoot: string,
  expected: string,
  trustStats: boolean,
) => {
  const [version, contentHash, statHash] = expected.split(":");
  if (version === "names")
    return (await calculateTreeNamesDigest(treeRoot)) === expected;
  if (version === "v3") {
    if (
      trustStats &&
      hashTreeStatEntries(await readTreeStatEntries(treeRoot)) === statHash
    ) {
      return true;
    }
    const records = await readTreeManifestRecords(treeRoot);
    return hashRecords(records) === contentHash;
  }
  return (
    hashTreeManifestRecords(await readTreeManifestRecords(treeRoot)) ===
    expected
  );
};

export type CapturedTreeEntry =
  | { kind: "directory"; relativeKey: string }
  | {
      kind: "file";
      relativeKey: string;
      sizeBytes: bigint;
      checksum: string;
    };

const sameTreeShape = (
  captured: CapturedTreeEntry[],
  onDisk: TreeStatEntry[],
) => {
  if (captured.length !== onDisk.length) return false;
  const sizes = new Map(
    onDisk.map((entry) => [
      entry.relativeKey,
      entry.kind === "file" ? entry.sizeBytes : null,
    ]),
  );
  return captured.every(
    (entry) =>
      sizes.has(entry.relativeKey) &&
      sizes.get(entry.relativeKey) ===
        (entry.kind === "file" ? entry.sizeBytes : null),
  );
};

const readTreeStatEntriesIfPlain = async (treeRoot: string) => {
  try {
    return await readTreeStatEntries(treeRoot);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (
      error instanceof StorageMutationAmbiguityError ||
      code === "ENOENT" ||
      code === "ENOTDIR"
    ) {
      return null;
    }
    throw error;
  }
};

/**
 * Every folder and file below a tree with file sizes, or null when the tree
 * is not there. A link or special file throws, like the manifest does.
 */
export const listStorageTree = async (
  treeRoot: string,
): Promise<Array<
  | { kind: "directory"; relativeKey: string }
  | { kind: "file"; relativeKey: string; sizeBytes: bigint }
> | null> => {
  try {
    return (await readTreeStatEntries(treeRoot)).map((entry) =>
      entry.kind === "directory"
        ? entry
        : {
            kind: "file",
            relativeKey: entry.relativeKey,
            sizeBytes: entry.sizeBytes,
          },
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
};

/**
 * The manifest of a tree whose files the metadata describes. When the disk
 * holds exactly those names and sizes, nothing changed while `buildEntries`
 * read checksums, and no file was written in the last few seconds, the manifest
 * also carries the tree's lstat fingerprint so the move or delete can skip
 * reading every byte. Otherwise it carries only the content digest, and
 * execution reads every byte and fails closed as before.
 */
export const captureTreeManifest = async (
  treeRoot: string,
  buildEntries: () => Promise<CapturedTreeEntry[]>,
) => {
  const before = await readTreeStatEntriesIfPlain(treeRoot);
  const entries = await buildEntries();
  const content = calculateCapturedTreeManifestDigest(entries);
  if (!before) return content;
  const settledBeforeNs = BigInt(Date.now() - TREE_STAT_SETTLE_MS) * 1_000_000n;
  const after = await readTreeStatEntriesIfPlain(treeRoot);
  if (!after || !sameTreeShape(entries, after)) return content;
  const settled = after.every(
    (entry) =>
      entry.kind === "directory" || entry.modifiedAtNs < settledBeforeNs,
  );
  const fingerprint = hashTreeStatEntries(after);
  return settled && fingerprint === hashTreeStatEntries(before)
    ? `v3:${content.slice("v2:".length)}:${fingerprint}`
    : content;
};

export const calculateCapturedTreeManifestDigest = (
  entries: CapturedTreeEntry[],
) => {
  const compareKeys = (left: string, right: string) => {
    const leftParts = left.split("/");
    const rightParts = right.split("/");
    for (
      let index = 0;
      index < Math.min(leftParts.length, rightParts.length);
      index += 1
    ) {
      const leftPart = leftParts[index]!;
      const rightPart = rightParts[index]!;
      if (leftPart < rightPart) return -1;
      if (leftPart > rightPart) return 1;
    }
    return leftParts.length - rightParts.length;
  };
  const records = [...entries]
    .sort((left, right) => compareKeys(left.relativeKey, right.relativeKey))
    .map((entry) =>
      entry.kind === "directory"
        ? `D ${entry.relativeKey}`
        : `F ${entry.relativeKey} ${entry.sizeBytes} ${entry.checksum}`,
    );
  return hashTreeManifestRecords(records);
};

type StoragePathState = Awaited<ReturnType<typeof pathState>>;
type StorageMutationStep = StorageMutationRecord["steps"][number];

const assertExpectedNodeExists = (state: StoragePathState) => {
  if (!state.exists) {
    throw new StorageMutationAmbiguityError("Expected mutation path missing.");
  }
};

const assertExpectedNodeType = (
  state: StoragePathState,
  step: StorageMutationStep,
) => {
  if (step.expectedNodeType && state.type !== step.expectedNodeType) {
    throw new StorageMutationAmbiguityError(
      "Mutation path has unexpected node type.",
    );
  }
};

const assertExpectedNodeSize = (
  state: StoragePathState,
  step: StorageMutationStep,
) => {
  if (
    step.expectedSizeBytes !== null &&
    state.size !== step.expectedSizeBytes
  ) {
    throw new StorageMutationAmbiguityError(
      "Mutation path has unexpected size.",
    );
  }
};

const assertExpectedNodeChecksum = async (
  candidate: string,
  state: StoragePathState,
  step: StorageMutationStep,
  trustStats: boolean,
) => {
  if (!step.expectedChecksum) return;
  if (
    trustStats &&
    step.expectedFileStat &&
    state.type === "file" &&
    fileStatKey(await lstat(candidate, { bigint: true })) ===
      step.expectedFileStat
  ) {
    return;
  }
  const checksum =
    state.type === "file" ? await computeFileSha256(candidate) : null;
  if (checksum !== step.expectedChecksum.toLowerCase()) {
    throw new StorageMutationAmbiguityError(
      "Mutation path checksum differs from intent.",
    );
  }
};

const assertExpectedTreeManifest = async (
  candidate: string,
  state: StoragePathState,
  step: StorageMutationStep,
  trustStats: boolean,
) => {
  if (!step.treeManifestDigest) return;
  if (
    state.type !== "directory" ||
    !(await treeManifestMatches(candidate, step.treeManifestDigest, trustStats))
  ) {
    throw new StorageMutationAmbiguityError(
      "Mutation tree differs from captured manifest.",
    );
  }
};

/**
 * Whether a step puts new bytes in place, which have to be the ones that were
 * sent. A file that is already stored moves as it is: refusing a damaged one
 * would only keep people from replacing or deleting it.
 */
const bringsNewBytes = (step: StorageMutationStep) =>
  step.sourceKey !== null &&
  normalizeStorageKey(step.sourceKey).startsWith("tmp/");

const validateExpectedNode = async (
  candidate: string,
  step: StorageMutationStep,
  trustStats: boolean,
  checkContent = true,
) => {
  const state = await pathState(candidate);
  assertExpectedNodeExists(state);
  assertExpectedNodeType(state, step);
  if (state.type === "file" && !checkContent) return;
  assertExpectedNodeSize(state, step);
  await assertExpectedNodeChecksum(candidate, state, step, trustStats);
  await assertExpectedTreeManifest(candidate, state, step, trustStats);
};

const syncHandle = async (handle: FileHandle, label: string) => {
  try {
    await handle.sync();
  } catch (error) {
    throw new StorageFilesystemUnsupportedError(
      `Storage filesystem cannot sync ${label}: ${
        error instanceof Error ? error.message : "unknown error"
      }`,
    );
  } finally {
    await handle.close();
  }
};

const isWindows = process.platform === "win32";
// Windows flushes only handles opened for writing; Linux refuses to open a
// directory for writing.
const syncFlags = isWindows ? "r+" : "r";

const directorySyncs = new Map<
  string,
  { running: Promise<void> | null; waiting: Promise<void> | null }
>();

// A flush covers every change made before it starts, so callers that arrive
// while one waits to start share it instead of flushing again.
export const syncDirectory = (directoryPath: string) => {
  let state = directorySyncs.get(directoryPath);
  if (!state) {
    state = { running: null, waiting: null };
    directorySyncs.set(directoryPath, state);
  }
  if (state.waiting) return state.waiting;
  const current = state;
  // A then callback never runs at once, so `waiting` is set before it clears.
  const waiting = (current.running ?? Promise.resolve())
    .catch(() => undefined)
    .then(async () => {
      let handle: FileHandle;
      try {
        handle = await open(directoryPath, syncFlags);
      } finally {
        // Callers that arrived while it opened still precede the flush.
        current.waiting = null;
      }
      const running = syncHandle(handle, "directory");
      current.running = running;
      try {
        await running;
      } finally {
        if (current.running === running) current.running = null;
        if (!current.running && !current.waiting) {
          directorySyncs.delete(directoryPath);
        }
      }
    });
  current.waiting = waiting;
  return waiting;
};
export const syncFile = async (filePath: string) =>
  syncHandle(await open(filePath, syncFlags), "file");

// Windows refuses a rename while another program, such as antivirus or an
// indexer, holds a file inside. Wait it out briefly; after that the error
// reaches the journal, which retries the mutation later.
const RENAME_BUSY_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);
const DISK_FULL_CODES = new Set(["ENOSPC", "EDQUOT"]);
const RENAME_BUSY_DEADLINE_MS = 5_000;
const renameWhenFree = async (source: string, target: string) => {
  const giveUpAt = Date.now() + RENAME_BUSY_DEADLINE_MS;
  for (let delayMs = 50; ; delayMs = Math.min(delayMs * 2, 1_000)) {
    try {
      return await rename(source, target);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? "";
      if (!isWindows || !RENAME_BUSY_CODES.has(code)) throw error;
      if (Date.now() + delayMs > giveUpAt) throw error;
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
};
const syncParents = async (...items: string[]) => {
  for (const parent of new Set(items.map((item) => path.dirname(item)))) {
    await syncDirectory(parent);
  }
};

const getOwnedArtifactRoot = (filesRoot: string, storageKey: string) => {
  const segments = normalizeStorageKey(storageKey).split("/");
  const ownedKind = ["backup", "incoming", "quarantine"].includes(
    segments[1] ?? "",
  );
  if (segments[0] !== "tmp" || !ownedKind || segments.length < 4) return null;
  return {
    artifactRoot: path.resolve(filesRoot, ...segments.slice(0, 3)),
    kindRoot: path.resolve(filesRoot, segments[0], segments[1]!),
  };
};

const removeArtifactDirectory = async (directory: string) => {
  try {
    await rmdir(directory);
    await syncParents(directory);
    return "removed" as const;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return "missing" as const;
    if (code === "ENOTEMPTY") return "not_empty" as const;
    throw error;
  }
};

const removeEmptyArtifactAncestors = async (
  filesRoot: string,
  storageKey: string,
  target: string,
) => {
  const owned = getOwnedArtifactRoot(filesRoot, storageKey);
  if (!owned) return false;
  let current = path.dirname(target);
  while (
    current === owned.artifactRoot ||
    current.startsWith(`${owned.artifactRoot}${path.sep}`)
  ) {
    const result = await removeArtifactDirectory(current);
    if (result === "not_empty") {
      await syncDirectory(current);
      return true;
    }
    current = path.dirname(current);
  }
  await syncDirectory(owned.kindRoot);
  return true;
};

const assertSafeDirectoryInfo = (
  info: Awaited<ReturnType<typeof lstat>>,
  message: string,
) => {
  if (info.isSymbolicLink() || !info.isDirectory()) {
    throw new StorageMutationAmbiguityError(message);
  }
};

const getRelativeStorageDirectory = async (
  filesRoot: string,
  target: string,
) => {
  const resolvedRoot = path.resolve(filesRoot);
  const resolvedTarget = path.resolve(target);
  const relative = path.relative(resolvedRoot, resolvedTarget);
  if (relative === "") {
    assertSafeDirectoryInfo(
      await lstat(resolvedRoot),
      "Storage root is not a safe directory.",
    );
    return null;
  }
  if (relative.startsWith("..") || path.isAbsolute(relative)) {
    throw new StorageMutationAmbiguityError(
      "Mutation directory escapes storage root.",
    );
  }
  await assertSafeStorageAncestors(resolvedRoot, resolvedTarget);
  return { resolvedRoot, relative };
};

const ensureDurableDirectorySegment = async ({
  current,
  next,
  beforeCreate,
}: {
  current: string;
  next: string;
  beforeCreate?: () => Promise<void>;
}) => {
  const state = await pathState(next);
  if (state.exists) {
    assertSafeDirectoryInfo(
      await lstat(next),
      "Mutation path has unsafe non-directory ancestor.",
    );
    return;
  }
  await beforeCreate?.();
  try {
    await mkdir(next);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    assertSafeDirectoryInfo(
      await lstat(next),
      "Mutation path has unsafe non-directory ancestor.",
    );
  }
  await syncDirectory(next);
  await syncDirectory(current);
};

const durableMkdirWithinRoot = async ({
  filesRoot,
  target,
  beforeCreate,
}: {
  filesRoot: string;
  target: string;
  beforeCreate?: () => Promise<void>;
}) => {
  const relativeDirectory = await getRelativeStorageDirectory(
    filesRoot,
    target,
  );
  if (!relativeDirectory) return;
  let current = relativeDirectory.resolvedRoot;
  for (const segment of relativeDirectory.relative.split(path.sep)) {
    const next = path.resolve(current, segment);
    await ensureDurableDirectorySegment({ current, next, beforeCreate });
    current = next;
  }
};

const STORAGE_FILESYSTEM_PROBE_TTL_MS = 60_000;

type StorageFilesystemTraits = {
  /** Names that differ only in letter case are one entry on this disk. */
  ignoresCase: boolean;
  /** A file can have two names, which a set-aside needs to never replace. */
  hardLinks: boolean;
  /** Names Windows refuses, such as `a:b` or `aux.js`, stay as written. */
  windowsUnsafeNames: boolean;
};

type FilesystemProbeCacheEntry = {
  probe: Promise<StorageFilesystemTraits>;
  verifiedAt: number | null;
};

const supportedFilesystemRoots = new Map<string, FilesystemProbeCacheEntry>();

// Each breaks a different Windows rule. A disk that can't hold one refuses it
// or changes it, as exFAT drops a trailing dot.
const WINDOWS_UNSAFE_NAMES = ['a<>:"|?*b', "dot.", "space ", "aux.txt", "CON"];

const keepsWindowsUnsafeNames = async (folder: string) => {
  // On Windows, writing `a:b` writes a hidden stream inside `a`.
  if (process.platform === "win32") return false;
  try {
    await mkdir(folder);
    for (const name of WINDOWS_UNSAFE_NAMES) {
      await (await open(path.join(folder, name), "wx")).close();
    }
    const kept = new Set(await readdir(folder));
    return WINDOWS_UNSAFE_NAMES.every((name) => kept.has(name));
  } catch {
    // Any refusal keeps the Windows rules, which fit every disk.
    return false;
  } finally {
    await rm(folder, { recursive: true, force: true }).catch(() => undefined);
  }
};

const probeStorageFilesystemSupport = async (
  filesRoot: string,
): Promise<StorageFilesystemTraits> => {
  const probeRoot = path.resolve(filesRoot, "tmp", "capability");
  const source = path.resolve(
    probeRoot,
    `probe-${process.pid}-${randomUUID()}`,
  );
  const target = `${source}.renamed`;
  try {
    await durableMkdirWithinRoot({ filesRoot, target: probeRoot });
    // Empty on purpose: a full disk can still rename and delete.
    await syncHandle(await open(source, "wx"), "file");
    const ignoresCase = (
      await pathState(path.join(probeRoot, path.basename(source).toUpperCase()))
    ).exists;
    const hardLinks = await link(source, `${source}.linked`).then(
      () => true,
      (error: NodeJS.ErrnoException) => {
        if (LINK_UNSUPPORTED_CODES.has(error.code ?? "")) return false;
        throw error;
      },
    );
    await rm(`${source}.linked`, { force: true });
    const windowsUnsafeNames = await keepsWindowsUnsafeNames(`${source}.names`);
    await rename(source, target);
    await syncDirectory(probeRoot);
    await rm(target);
    await syncDirectory(probeRoot);
    return { ignoresCase, hardLinks, windowsUnsafeNames };
  } catch (error) {
    await rm(source, { force: true }).catch(() => undefined);
    await rm(`${source}.linked`, { force: true }).catch(() => undefined);
    await rm(target, { force: true }).catch(() => undefined);
    // A permission error keeps its code so health checks can show the chown fix.
    if (
      error instanceof StorageFilesystemUnsupportedError ||
      (error as NodeJS.ErrnoException).code === "EACCES"
    ) {
      throw error;
    }
    throw new StorageFilesystemUnsupportedError(
      `Storage lacks atomic rename/fsync support: ${
        error instanceof Error ? error.message : "unknown error"
      }`,
    );
  }
};

export const assertStorageFilesystemSupported = async (filesRoot: string) => {
  const resolvedRoot = path.resolve(filesRoot);
  const existing = supportedFilesystemRoots.get(resolvedRoot);
  if (
    existing &&
    (existing.verifiedAt === null ||
      Date.now() - existing.verifiedAt < STORAGE_FILESYSTEM_PROBE_TTL_MS)
  ) {
    return existing.probe;
  }
  const entry: FilesystemProbeCacheEntry = {
    probe: Promise.resolve({
      ignoresCase: false,
      hardLinks: true,
      windowsUnsafeNames: false,
    }),
    verifiedAt: null,
  };
  entry.probe = probeStorageFilesystemSupport(resolvedRoot)
    .then((traits) => {
      entry.verifiedAt = Date.now();
      return traits;
    })
    .catch((error) => {
      if (supportedFilesystemRoots.get(resolvedRoot) === entry) {
        supportedFilesystemRoots.delete(resolvedRoot);
      }
      throw error;
    });
  supportedFilesystemRoots.set(resolvedRoot, entry);
  return entry.probe;
};

/**
 * Answers from the last test, however old, so asking never wakes a sleeping
 * disk. A write tests again after a minute, and forgets the old answer when
 * that fails.
 */
export const assertStorageFilesystemWasSupported = (filesRoot: string) =>
  supportedFilesystemRoots.get(path.resolve(filesRoot))?.probe ??
  assertStorageFilesystemSupported(filesRoot);

const assertRenamePaths = (step: StorageMutationStep) => {
  if (!step.sourceKey || !step.targetKey) {
    throw new StorageMutationAmbiguityError(
      "Rename step lacks source or target.",
    );
  }
};

const renameFingerprintValidators: Record<
  string,
  (step: StorageMutationStep) => void
> = {
  file: (step) => {
    if (step.expectedChecksum) return;
    throw new StorageMutationAmbiguityError(
      "File rename lacks a captured checksum.",
    );
  },
  // A folder moves with whatever is in it, so it needs no fingerprint. A folder
  // about to be deleted for good has one.
  directory: () => undefined,
};

const assertRenameStepIntent = (step: StorageMutationStep) => {
  assertRenamePaths(step);
  const validateFingerprint =
    renameFingerprintValidators[step.expectedNodeType ?? ""];
  if (!validateFingerprint) {
    throw new StorageMutationAmbiguityError(
      "Rename step lacks a supported node fingerprint.",
    );
  }
  validateFingerprint(step);
};

const isCaseOnlyRename = async (source: string, target: string) => {
  if (
    source === target ||
    path.dirname(source) !== path.dirname(target) ||
    source.toLowerCase() !== target.toLowerCase()
  ) {
    return false;
  }
  return isSameNode(source, target);
};

const readStepPaths = async (filesRoot: string, step: StorageMutationStep) => {
  const source = resolveMutationStoragePath(filesRoot, step.sourceKey!);
  const target = resolveMutationStoragePath(filesRoot, step.targetKey!);
  await Promise.all([
    assertSafeStorageAncestors(filesRoot, source),
    assertSafeStorageAncestors(filesRoot, target),
  ]);
  const [sourceState, targetState] = await Promise.all([
    pathState(source),
    pathState(target),
  ]);
  return { source, target, sourceState, targetState };
};

const resolveRenameState = async (
  filesRoot: string,
  step: StorageMutationStep,
) => {
  const { source, target, sourceState, targetState } = await readStepPaths(
    filesRoot,
    step,
  );
  if (sourceState.exists && targetState.exists) {
    if (!(await isCaseOnlyRename(source, target))) {
      throw new StorageMutationAmbiguityError(
        "Both rename source and target exist.",
      );
    }
    // On a disk that ignores case both names find the same entry; the
    // directory listing shows which spelling it has now.
    const spelled = await readdir(path.dirname(target));
    const hasSource = spelled.includes(path.basename(source));
    const hasTarget = spelled.includes(path.basename(target));
    if (hasSource && hasTarget) {
      throw new StorageMutationAmbiguityError(
        "Both rename source and target exist.",
      );
    }
    if (hasTarget) {
      return { source, target, sourceState: { exists: false as const } };
    }
    return { source, target, sourceState };
  }
  if (!sourceState.exists && !targetState.exists) {
    throw new StorageMutationAmbiguityError(
      "Both rename source and target are missing.",
    );
  }
  return { source, target, sourceState };
};

/** Whether a rename that finds both of its names knows which one to keep. */
export const renameCanResume = async (
  filesRoot: string,
  step: StorageMutationStep,
) => {
  try {
    await resolveRenameState(filesRoot, step);
    return true;
  } catch (error) {
    if (error instanceof StorageMutationAmbiguityError) return false;
    throw error;
  }
};

const syncRenameSource = async (source: string, state: StoragePathState) => {
  if (state.type === "file") {
    await syncFile(source);
    return;
  }
  if (state.type === "directory") await syncDirectory(source);
};

/**
 * Whether the folder at a key is the one a change moves: it holds one of the
 * first files the drive has inside it. Without such files nothing can be lost.
 */
export const holdsTreeFiles = async (
  filesRoot: string,
  { ownerUserId, sourceKey, targetKey }: FolderTreeChange,
  key: string,
) => {
  const files = await getDb()
    .selectFrom("File")
    .select(["storageKey", "sizeBytes"])
    .where("ownerUserId", "=", ownerUserId)
    .where("storageStatus", "=", "available")
    .where(
      sql<boolean>`(starts_with("storageKey", ${`${sourceKey}/`}) OR starts_with("storageKey", ${`${targetKey}/`}))`,
    )
    .limit(50)
    .execute();
  for (const file of files) {
    const from = file.storageKey.startsWith(`${sourceKey}/`)
      ? sourceKey
      : targetKey;
    const state = await pathState(
      resolveMutationStoragePath(
        filesRoot,
        key + file.storageKey.slice(from.length),
      ),
    );
    if (state.exists && state.type === "file" && state.size === file.sizeBytes)
      return true;
  }
  return files.length === 0;
};

const applyRename = async (
  filesRoot: string,
  step: StorageMutationStep,
  assertLease: () => Promise<void>,
  trustStats: boolean,
  checkContent = bringsNewBytes(step),
  tree: FolderTreeChange | null = null,
) => {
  assertRenameStepIntent(step);
  const { source, target, sourceState } = await resolveRenameState(
    filesRoot,
    step,
  );
  if (!sourceState.exists) {
    // Only its content tells a landed move from somebody else's file there.
    await validateExpectedNode(target, step, trustStats);
    if (
      tree &&
      !tree.accepted &&
      !(await holdsTreeFiles(filesRoot, tree, step.targetKey!))
    ) {
      throw new StorageMutationAmbiguityError(
        "The folder in the new place holds none of the known files.",
      );
    }
    // The move may have landed just before a crash, ahead of its flush.
    await syncDirectory(path.dirname(target));
    return;
  }
  try {
    await validateExpectedNode(source, step, trustStats, checkContent);
  } catch (error) {
    throw error instanceof StorageMutationAmbiguityError
      ? new StorageMutationStaleCaptureError(error.message)
      : error;
  }
  await syncRenameSource(source, sourceState);
  // Staging writers may have synced the node but not its directory entry.
  // Persist the source entry before a rename can remove it.
  await syncDirectory(path.dirname(source));
  await durableMkdirWithinRoot({
    filesRoot,
    target: path.dirname(target),
    beforeCreate: assertLease,
  });
  await assertLease();
  await renameWhenFree(source, target);
  await syncParents(source, target);
};

const applyMkdir = async (
  filesRoot: string,
  step: StorageMutationRecord["steps"][number],
  assertLease: () => Promise<void>,
) => {
  if (!step.targetKey) {
    throw new StorageMutationAmbiguityError("Mkdir step lacks target.");
  }
  if (!step.treeManifestDigest) {
    throw new StorageMutationAmbiguityError(
      "Mkdir step lacks a captured empty-directory manifest.",
    );
  }
  const target = resolveMutationStoragePath(filesRoot, step.targetKey);
  await assertSafeStorageAncestors(filesRoot, target);
  const state = await pathState(target);
  if (state.exists && state.type !== "directory") {
    throw new StorageMutationAmbiguityError(
      "Mkdir target has unexpected node type.",
    );
  }
  if (!state.exists) {
    await durableMkdirWithinRoot({
      filesRoot,
      target,
      beforeCreate: assertLease,
    });
  } else if (
    !(await treeManifestMatches(target, step.treeManifestDigest, false))
  ) {
    throw new StorageMutationAmbiguityError(
      "Existing mkdir target is not the captured empty directory.",
    );
  }
  await syncDirectory(target);
};

const isSameNode = async (left: string, right: string) => {
  const [leftInfo, rightInfo] = await Promise.all([
    lstat(left, { bigint: true }),
    lstat(right, { bigint: true }),
  ]);
  return leftInfo.dev === rightInfo.dev && leftInfo.ino === rightInfo.ino;
};

// Filesystems without hard links refuse `link` with one of these.
const LINK_UNSUPPORTED_CODES = new Set([
  "EPERM",
  "ENOTSUP",
  "EOPNOTSUPP",
  "EXDEV",
  "EMLINK",
]);

const assertTargetStillFree = async (target: string) => {
  if ((await pathState(target)).exists) {
    throw new StorageMutationAmbiguityError(
      "Set-aside target appeared before the move.",
    );
  }
};

// A file moves by link then unlink: `link` refuses to replace anything at the
// new name. A folder rename refuses to replace a folder that holds anything.
// Without hard links nothing can promise a file is not replaced (a rename
// replaces, and Node has no rename that refuses), so the step stops instead.
const moveWithoutReplacing = async (
  source: string,
  target: string,
  state: StoragePathState,
  assertLease: () => Promise<void>,
) => {
  if (state.type === "file") {
    try {
      await link(source, target);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? "";
      if (code === "EEXIST") await assertTargetStillFree(target);
      if (!LINK_UNSUPPORTED_CODES.has(code)) throw error;
      throw new StorageMutationAmbiguityError(
        "Storage cannot set a file aside without hard links.",
      );
    }
    await syncDirectory(path.dirname(target));
    // The sync can outlast the lease; another worker may own the step now.
    await assertLease();
    await unlink(source);
    return;
  }
  await assertTargetStillFree(target);
  await renameWhenFree(source, target);
};

/**
 * Moves a copy Staaash keeps to a name nobody uses. Like a rename it checks the
 * captured fingerprint first and is safe to repeat; unlike one it never
 * replaces anything at the new name. A crash between link and unlink leaves
 * one file under both names, which the next attempt finishes.
 */
const applySetAside = async (
  filesRoot: string,
  step: StorageMutationStep,
  assertLease: () => Promise<void>,
  trustStats: boolean,
) => {
  assertRenameStepIntent(step);
  const { source, target, sourceState, targetState } = await readStepPaths(
    filesRoot,
    step,
  );
  if (sourceState.exists && targetState.exists) {
    if (sourceState.type !== "file" || !(await isSameNode(source, target))) {
      throw new StorageMutationAmbiguityError(
        "Both set-aside source and target exist.",
      );
    }
    await validateExpectedNode(target, step, false);
    // A link seen is not yet a link kept: seal the new name before the old
    // one goes, as the first attempt does.
    await syncDirectory(path.dirname(target));
    await assertLease();
    await unlink(source);
    await syncParents(source, target);
    return;
  }
  if (!sourceState.exists && !targetState.exists) {
    throw new StorageMutationAmbiguityError(
      "Both set-aside source and target are missing.",
    );
  }
  if (!sourceState.exists) {
    await validateExpectedNode(target, step, false);
    // Seal both: the unlink may be on disk no more than the link was. A
    // missing old folder holds no name to bring back.
    await syncDirectory(path.dirname(target));
    await syncDirectory(path.dirname(source)).catch((error) => {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    });
    return;
  }
  await validateExpectedNode(source, step, trustStats);
  await syncRenameSource(source, sourceState);
  await syncDirectory(path.dirname(source));
  await durableMkdirWithinRoot({
    filesRoot,
    target: path.dirname(target),
    beforeCreate: assertLease,
  });
  await assertLease();
  await moveWithoutReplacing(source, target, sourceState, assertLease);
  await syncParents(source, target);
};

// Parents first; anything but a plain folder stops the walk.
const listOnlyFolders = async (root: string) => {
  const folders = [root];
  for (let index = 0; index < folders.length; index += 1) {
    for (const entry of await readdir(folders[index]!, {
      withFileTypes: true,
    })) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) {
        throw new StorageMutationAmbiguityError(
          "Leftover folder to remove holds files.",
        );
      }
      folders.push(path.resolve(folders[index]!, entry.name));
    }
  }
  return folders;
};

/**
 * Removes a leftover tree that holds only folders, deepest first. `rmdir`
 * refuses a folder that holds anything, so no byte can be lost this way.
 */
const applyRemoveEmptyTree = async (
  filesRoot: string,
  step: StorageMutationStep,
  assertLease: () => Promise<void>,
) => {
  if (!step.targetKey) {
    throw new StorageMutationAmbiguityError("Remove step lacks target.");
  }
  const target = resolveMutationStoragePath(filesRoot, step.targetKey);
  await assertSafeStorageAncestors(filesRoot, target);
  const state = await pathState(target);
  if (state.exists) {
    if (state.type !== "directory") {
      throw new StorageMutationAmbiguityError(
        "Leftover to remove is not a folder.",
      );
    }
    const folders = await listOnlyFolders(target);
    await assertLease();
    for (const folder of folders.reverse()) {
      try {
        await rmdir(folder);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOTEMPTY") {
          throw new StorageMutationAmbiguityError(
            "Leftover folder to remove holds files.",
          );
        }
        throw error;
      }
    }
  }
  await syncParents(target);
};

const deleteMutationFile = async (
  target: string,
  step: StorageMutationStep,
  assertLease: () => Promise<void>,
) => {
  await validateExpectedNode(target, step, false, false);
  await assertLease();
  await rm(target);
};

const deleteMutationTree = async (
  target: string,
  state: StoragePathState,
  step: StorageMutationStep,
  assertLease: () => Promise<void>,
  allowOwnedPartialTreeDelete: boolean,
  trustStats: boolean,
) => {
  if (state.type !== "directory") {
    throw new StorageMutationAmbiguityError(
      "Tree-delete target is not directory.",
    );
  }
  if (!step.treeManifestDigest) {
    throw new StorageMutationAmbiguityError(
      "Tree-delete step lacks captured manifest.",
    );
  }
  if (
    !allowOwnedPartialTreeDelete &&
    !(await treeManifestMatches(target, step.treeManifestDigest, trustStats))
  ) {
    throw new StorageMutationAmbiguityError(
      "Tree-delete content differs from captured manifest.",
    );
  }
  await assertLease();
  await rm(target, { recursive: true });
};

const removeMutationDirectory = async (
  target: string,
  state: StoragePathState,
  assertLease: () => Promise<void>,
) => {
  if (state.type !== "directory") {
    throw new StorageMutationAmbiguityError(
      "Empty-directory target is not directory.",
    );
  }
  await assertLease();
  try {
    await rmdir(target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOTEMPTY") {
      throw new StorageMutationAmbiguityError(
        "Directory expected empty contains untracked entries.",
      );
    }
    throw error;
  }
};

/** Seals a name that is gone, and drops the folders it leaves empty. */
const sealDeletedName = async (
  filesRoot: string,
  storageKey: string,
  target: string,
) => {
  if (await removeEmptyArtifactAncestors(filesRoot, storageKey, target)) return;
  await syncParents(target).catch((error) => {
    // The folder is gone too, and the name with it.
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  });
};

const applyDelete = async (
  filesRoot: string,
  step: StorageMutationRecord["steps"][number],
  assertLease: () => Promise<void>,
  allowOwnedPartialTreeDelete: boolean,
  trustStats: boolean,
) => {
  const key = step.targetKey ?? step.sourceKey;
  if (!key) {
    throw new StorageMutationAmbiguityError("Delete step lacks target.");
  }
  const target = resolveMutationStoragePath(filesRoot, key);
  await assertSafeStorageAncestors(filesRoot, target);
  const state = await pathState(target);
  if (!state.exists) {
    // The unlink may have completed before a crash. Seal its directory entry
    // before durably inferring the step as applied.
    await sealDeletedName(filesRoot, key, target);
    return;
  }
  if (step.action === "delete_file") {
    await deleteMutationFile(target, step, assertLease);
  } else if (step.action === "delete_tree") {
    await deleteMutationTree(
      target,
      state,
      step,
      assertLease,
      allowOwnedPartialTreeDelete,
      trustStats,
    );
  } else {
    await removeMutationDirectory(target, state, assertLease);
  }
  await syncParents(target);
  await removeEmptyArtifactAncestors(filesRoot, key, target);
};

const DELETES_AT_ONCE = 16;

const deleteStoredFile = async (filesRoot: string, storageKey: string) => {
  const target = resolveMutationStoragePath(filesRoot, storageKey);
  await assertSafeStorageAncestors(filesRoot, target);
  const state = await pathState(target);
  // Something else took its place, so it is not ours to delete.
  if (state.exists && state.type !== "file") return;
  if (state.exists) await rm(target);
  // Each file has its own folder for previews, so the last one takes it along.
  const folder = path.dirname(target);
  const folderState = storageKey.startsWith("derivatives/")
    ? await removeArtifactDirectory(folder)
    : "not_empty";
  if (folderState === "removed") return;
  await sealDeletedName(
    filesRoot,
    storageKey,
    folderState === "missing" ? folder : target,
  );
};

/** Previews and older versions of files that are deleted for good. */
const deleteStoredFiles = async (
  filesRoot: string,
  storageKeys: string[],
  assertLease: () => void,
) => {
  for (let start = 0; start < storageKeys.length; start += DELETES_AT_ONCE) {
    assertLease();
    await Promise.all(
      storageKeys
        .slice(start, start + DELETES_AT_ONCE)
        .map((storageKey) => deleteStoredFile(filesRoot, storageKey)),
    );
  }
};

const isCleanup = (action: string) =>
  action === "delete_file" ||
  action === "delete_tree" ||
  action === "remove_empty_directory";

const isOwnedQuarantineTreeDelete = (
  mutation: StorageMutationRecord,
  step: StorageMutationRecord["steps"][number],
) => {
  if (step.action !== "delete_tree" || !step.targetKey) return false;
  const parts = normalizeStorageKey(step.targetKey).split("/");
  if (parts.length < 3 || parts[0] !== "tmp" || parts[1] !== "quarantine") {
    return false;
  }
  return mutation.steps.some(
    (candidate) =>
      candidate.action === "rename" &&
      candidate.targetKey === step.targetKey &&
      candidate.status === "applied",
  );
};

const shouldApplyStorageStep = (
  step: StorageMutationStep,
  phase: "forward" | "cleanup",
) =>
  step.status !== "applied" && isCleanup(step.action) === (phase === "cleanup");

const applyFilesystemStep = async ({
  mutation,
  filesRoot,
  step,
  assertLease,
}: {
  mutation: StorageMutationRecord;
  filesRoot: string;
  step: StorageMutationStep;
  assertLease: () => Promise<void>;
}) => {
  // The first attempt runs right after capture; any later attempt follows a
  // crash or failure and checks every byte.
  const trustStats = mutation.attemptCount === 1;
  if (step.action === "rename") {
    await applyRename(
      filesRoot,
      step,
      assertLease,
      trustStats,
      undefined,
      folderTreeOf(mutation.intentJson),
    );
    return;
  }
  if (step.action === "mkdir") {
    await applyMkdir(filesRoot, step, assertLease);
    return;
  }
  if (step.action === "set_aside") {
    await applySetAside(filesRoot, step, assertLease, trustStats);
    return;
  }
  if (step.action === "remove_empty_tree") {
    await applyRemoveEmptyTree(filesRoot, step, assertLease);
    return;
  }
  await applyDelete(
    filesRoot,
    step,
    assertLease,
    isOwnedQuarantineTreeDelete(mutation, step),
    trustStats,
  );
};

// An upload group moves separate staged files into one folder, so its moves
// can run side by side and share their folder flushes.
const UPLOAD_STEPS_AT_ONCE = 8;

export const applyStorageMutationSteps = async ({
  mutation,
  filesRoot,
  leaseOwner,
  leaseToken,
  phase,
  leaseFailure,
  afterFilesystemStep,
}: {
  mutation: StorageMutationRecord;
  filesRoot: string;
  leaseOwner: string;
  leaseToken: bigint;
  phase: "forward" | "cleanup";
  leaseFailure?: () => unknown;
  afterFilesystemStep?: (
    step: StorageMutationRecord["steps"][number],
  ) => Promise<void>;
}) => {
  const assertLease = async () => {
    const failure = leaseFailure?.();
    if (failure) throw failure;
    await renewStorageMutationLease({
      id: mutation.id,
      leaseOwner,
      leaseToken,
    });
  };
  const pending = mutation.steps.filter((step) =>
    shouldApplyStorageStep(step, phase),
  );
  const atOnce =
    mutation.kind === "upload_create" &&
    phase === "forward" &&
    pending.every((step) => step.action === "rename")
      ? UPLOAD_STEPS_AT_ONCE
      : 1;
  for (let at = 0; at < pending.length; at += atOnce) {
    const batch = pending.slice(at, at + atOnce);
    await assertLease();
    const outcomes = await Promise.allSettled(
      batch.map((step) =>
        applyFilesystemStep({ mutation, filesRoot, step, assertLease }),
      ),
    );
    await recordStepBatch({
      mutationId: mutation.id,
      leaseOwner,
      leaseToken,
      batch,
      outcomes,
      afterFilesystemStep,
    });
  }
};

/** Records which steps of a batch landed and which failed, then throws the failure. */
const recordStepBatch = async ({
  mutationId,
  leaseOwner,
  leaseToken,
  batch,
  outcomes,
  afterFilesystemStep,
}: {
  mutationId: string;
  leaseOwner: string;
  leaseToken: bigint;
  batch: StorageMutationStep[];
  outcomes: PromiseSettledResult<void>[];
  afterFilesystemStep?: (step: StorageMutationStep) => Promise<void>;
}) => {
  const applied = batch.filter(
    (_step, index) => outcomes[index]!.status === "fulfilled",
  );
  const failures = outcomes.flatMap((outcome, index) =>
    outcome.status === "rejected"
      ? [{ step: batch[index]!, error: outcome.reason as unknown }]
      : [],
  );
  // An outcome in doubt outranks one that a retry can fix, even when
  // recording the rest of the batch fails.
  const inDoubt = failures.find(
    ({ error }) =>
      error instanceof StorageMutationAmbiguityError ||
      error instanceof StorageMutationIntentError ||
      error instanceof StorageMutationFenceError,
  );
  try {
    for (const step of applied) await afterFilesystemStep?.(step);
    if (applied.length > 0) {
      await markStorageMutationStepsApplied({
        mutationId,
        stepIds: applied.map((step) => step.id),
        leaseOwner,
        leaseToken,
      });
      for (const step of applied) step.status = "applied";
    }
    for (const { step, error } of failures) {
      await markStorageMutationStepFailed({
        mutationId,
        stepId: step.id,
        leaseOwner,
        leaseToken,
        error: messageOf(error),
      });
    }
  } catch (bookkeepingError) {
    throw inDoubt?.error ?? bookkeepingError;
  }
  const failure = inDoubt ?? failures[0];
  if (failure) throw failure.error;
};

const messageOf = (error: unknown) =>
  error instanceof Error ? error.message : "Unknown storage mutation error.";

export type StorageMutationExecutionBoundary =
  | "filesystem_step_applied"
  | "forward_steps_applied"
  | "metadata_chunk_applied"
  | "metadata_committed"
  | "finalization_started"
  | "cleanup_steps_applied"
  | "completed";

type StorageMutationExecutionHook = (
  boundary: StorageMutationExecutionBoundary,
  step?: StorageMutationRecord["steps"][number],
) => Promise<void>;

/**
 * Fault-injection signal used by crash-boundary tests. It deliberately bypasses
 * retry bookkeeping so the durable journal remains exactly as a terminated
 * process left it.
 */
export class StorageMutationAbruptInterruptionError extends Error {
  constructor(boundary: StorageMutationExecutionBoundary) {
    super(`Abrupt interruption at ${boundary}.`);
    this.name = "StorageMutationAbruptInterruptionError";
  }
}

type ExecuteClaimedStorageMutationInput<T> = {
  mutation: StorageMutationRecord;
  filesRoot: string;
  leaseOwner: string;
  leaseToken: bigint;
  commitMetadata: (tx: Db) => Promise<T>;
  resultJson?: (result: T) => JsonValue | undefined;
  executionHook?: StorageMutationExecutionHook;
};

const resultJsonForCompletion = <T>(
  mutation: StorageMutationRecord,
  result: T,
  resultJson?: (result: T) => JsonValue | undefined,
) => {
  const current = resultJson?.(result);
  if (current !== undefined) return current;
  return mutation.resultJson === null
    ? undefined
    : (mutation.resultJson as JsonValue);
};

const startLeaseRenewal = ({
  mutationId,
  leaseOwner,
  leaseToken,
  onFailure,
}: {
  mutationId: string;
  leaseOwner: string;
  leaseToken: bigint;
  onFailure(error: unknown): void;
}) => {
  const timer = setInterval(() => {
    void renewStorageMutationLease({
      id: mutationId,
      leaseOwner,
      leaseToken,
    }).catch(onFailure);
  }, STORAGE_MUTATION_RENEW_MS);
  timer.unref();
  return timer;
};

// Pre-commit attempts before a transient failure is rolled back instead of
// retried. With 2^n second backoff this is roughly half an hour.
export const STORAGE_MUTATION_MAX_PRECOMMIT_ATTEMPTS = 11;

const permanentRejectionOf = (error: unknown) => {
  if (error instanceof StorageMutationRejectedError) return error;
  if ((error as NodeJS.ErrnoException | null)?.code === "ENAMETOOLONG") {
    return new StorageMutationRejectedError("STORAGE_PATH_TOO_LONG");
  }
  return null;
};

// A purge, the worker's own work and fail-closed errors are never rolled back.
// A change a review rewrote only goes forward: rolling it back would reverse
// the owner's choice.
const mayAbort = (error: unknown, mutation: StorageMutationRecord) =>
  USER_STORAGE_MUTATION_KINDS.has(mutation.kind) &&
  !storageReviewOutcomeOf(mutation.intentJson) &&
  !(error instanceof StorageMutationAmbiguityError) &&
  !(error instanceof StorageMutationIntentError) &&
  !(error instanceof StorageMutationFenceError);

/** Another program has the file open, and Windows then refuses. */
export const isWindowsBusyError = (error: unknown) =>
  isWindows &&
  RENAME_BUSY_CODES.has((error as NodeJS.ErrnoException | null)?.code ?? "");

/**
 * Whether every forward step left its item where it was. Then the outcome is
 * not in doubt, on the first attempt or after a crash.
 */
const nothingMoved = async (
  filesRoot: string,
  mutation: StorageMutationRecord,
) => {
  for (const step of mutation.steps) {
    if (step.status === "applied") return false;
    if (isCleanup(step.action)) continue;
    if (await renameLanded(filesRoot, step)) return false;
  }
  return true;
};

const rejectionWhenNothingMoved = (
  error: unknown,
  mutation: StorageMutationRecord,
) => {
  // The plan is fingerprinted before its locks are taken, so an upload that
  // finishes in between leaves a stale fingerprint. A trashed folder that got
  // another file in between stays in the trash.
  if (error instanceof StorageMutationStaleCaptureError) {
    return (USER_STORAGE_MUTATION_KINDS.has(mutation.kind) ||
      mutation.kind === "folder_purge") &&
      !storageReviewOutcomeOf(mutation.intentJson)
      ? new StorageMutationRejectedError("STORAGE_ITEM_CHANGED")
      : null;
  }
  // An upload keeps trying by itself: its bytes are already here. Anything
  // else would only keep the item closed until the next try.
  if (!mayAbort(error, mutation) || mutation.steps.some(bringsNewBytes)) {
    return null;
  }
  return new StorageMutationRejectedError(
    isWindowsBusyError(error)
      ? "STORAGE_ITEM_IN_USE"
      : DISK_FULL_CODES.has((error as NodeJS.ErrnoException).code ?? "")
        ? "UPLOAD_STORAGE_CAPACITY_EXCEEDED"
        : "STORAGE_MUTATION_ABORTED",
  );
};

const abortReasonFor = async (
  error: unknown,
  mutation: StorageMutationRecord,
  filesRoot: string,
) => {
  const rejection = mayAbort(error, mutation) && permanentRejectionOf(error);
  if (rejection) return rejection;
  const early = rejectionWhenNothingMoved(error, mutation);
  if (early && (await nothingMoved(filesRoot, mutation).catch(() => false))) {
    return early;
  }
  return mayAbort(error, mutation) &&
    mutation.attemptCount >= STORAGE_MUTATION_MAX_PRECOMMIT_ATTEMPTS
    ? new StorageMutationRejectedError("STORAGE_MUTATION_ABORTED")
    : null;
};

const removeUndoneDirectory = async (
  filesRoot: string,
  step: StorageMutationStep,
) => {
  if (!step.targetKey) return;
  const target = resolveMutationStoragePath(filesRoot, step.targetKey);
  await assertSafeStorageAncestors(filesRoot, target);
  const result = await removeArtifactDirectory(target);
  if (result === "not_empty") {
    throw new StorageMutationAmbiguityError(
      "Created directory gained entries before rollback.",
    );
  }
};

// A rename lands before it is recorded, so a step that is not marked applied
// may still have moved its node.
const renameLanded = async (filesRoot: string, step: StorageMutationStep) => {
  if (!step.sourceKey || !step.targetKey) return false;
  const existsAt = async (storageKey: string) => {
    try {
      const state = await pathState(
        resolveMutationStoragePath(filesRoot, storageKey),
      );
      return state.exists;
    } catch (error) {
      // A name the filesystem cannot hold was never created.
      if ((error as NodeJS.ErrnoException).code === "ENAMETOOLONG") {
        return false;
      }
      throw error;
    }
  };
  const [source, target] = await Promise.all([
    existsAt(step.sourceKey),
    existsAt(step.targetKey),
  ]);
  return !source && target;
};

// Reverse forward steps, newest first. Renames reuse the idempotent forward
// implementation with source and target swapped, so fingerprints are checked
// and a crash mid-undo can be resumed.
const undoForwardSteps = async (
  mutation: StorageMutationRecord,
  filesRoot: string,
  assertLease: () => Promise<void>,
) => {
  for (const step of [...mutation.steps].reverse()) {
    if (isCleanup(step.action)) continue;
    if (step.action === "rename") {
      if (step.status !== "applied" && !(await renameLanded(filesRoot, step))) {
        continue;
      }
      await applyRename(
        filesRoot,
        { ...step, sourceKey: step.targetKey, targetKey: step.sourceKey },
        assertLease,
        false,
        false,
      );
    } else if (step.action === "mkdir" && step.status === "applied") {
      await assertLease();
      await removeUndoneDirectory(filesRoot, step);
    }
  }
};

const rollBackAndAbort = async ({
  mutation,
  filesRoot,
  leaseOwner,
  leaseToken,
  rejection,
  error,
}: {
  mutation: StorageMutationRecord;
  filesRoot: string;
  leaseOwner: string;
  leaseToken: bigint;
  rejection: StorageMutationRejectedError;
  error: unknown;
}) => {
  // A commit can succeed even when its acknowledgement is lost. Never undo
  // bytes that committed metadata, or any committed bulk chunk, points at.
  const current = await findStorageMutation(mutation.id);
  if (
    current?.metadataCommittedAt ||
    current?.metadataOperationsApplied ||
    current?.status !== "running"
  ) {
    return false;
  }
  if (mutation.steps.some((step) => step.status === "applied")) {
    await forgetAppliedStorageMutationSteps({
      mutationId: mutation.id,
      leaseOwner,
      leaseToken,
    });
  }
  await undoForwardSteps(mutation, filesRoot, () =>
    renewStorageMutationLease({ id: mutation.id, leaseOwner, leaseToken }),
  );
  await abortStorageMutation({
    mutationId: mutation.id,
    leaseOwner,
    leaseToken,
    rejection,
    error: messageOf(error),
  });
  return true;
};

const persistExecutionFailure = async ({
  error,
  mutationId,
  leaseOwner,
  leaseToken,
}: {
  error: unknown;
  mutationId: string;
  leaseOwner: string;
  leaseToken: bigint;
}) => {
  if (
    error instanceof StorageMutationAmbiguityError ||
    error instanceof StorageMutationIntentError
  ) {
    await requireStorageMutationRecovery({
      mutationId,
      leaseOwner,
      leaseToken,
      error: error.message,
    }).catch(() => undefined);
    return;
  }
  await retryStorageMutation({
    mutationId,
    leaseOwner,
    leaseToken,
    error: messageOf(error),
  }).catch(() => undefined);
};

const executeStorageMutationPhases = async <T>({
  mutation,
  filesRoot,
  leaseOwner,
  leaseToken,
  commitMetadata,
  resultJson,
  hook,
  leaseFailure,
}: ExecuteClaimedStorageMutationInput<T> & {
  hook: StorageMutationExecutionHook;
  leaseFailure(): unknown;
}) => {
  const afterFilesystemStep = (step: StorageMutationRecord["steps"][number]) =>
    hook("filesystem_step_applied", step);
  await applyStorageMutationSteps({
    mutation,
    filesRoot,
    leaseOwner,
    leaseToken,
    phase: "forward",
    leaseFailure,
    afterFilesystemStep,
  });
  await hook("forward_steps_applied");
  await applyStorageMutationBulkMetadata({
    mutationId: mutation.id,
    ownerUserId: mutation.ownerUserId,
    intentJson: mutation.intentJson,
    leaseOwner,
    leaseToken,
    deleteStored: (storageKeys) =>
      deleteStoredFiles(filesRoot, storageKeys, () => {
        if (leaseFailure()) throw leaseFailure();
      }),
    afterChunk: () => hook("metadata_chunk_applied"),
  });
  const result = await commitStorageMutationMetadata({
    mutationId: mutation.id,
    ownerUserId: mutation.ownerUserId,
    leaseOwner,
    leaseToken,
    callback: commitMetadata,
    resultJson,
    changeFeedEntities: committedChangeFeedEntities(mutation.intentJson),
  });
  await hook("metadata_committed");
  await beginStorageMutationFinalization({
    mutationId: mutation.id,
    leaseOwner,
    leaseToken,
  });
  await hook("finalization_started");
  await applyStorageMutationSteps({
    mutation,
    filesRoot,
    leaseOwner,
    leaseToken,
    phase: "cleanup",
    leaseFailure,
    afterFilesystemStep,
  });
  await hook("cleanup_steps_applied");
  await completeStorageMutation({
    mutationId: mutation.id,
    leaseOwner,
    leaseToken,
    resultJson: resultJsonForCompletion(mutation, result, resultJson),
    undone: storageReviewOutcomeOf(mutation.intentJson) === "undone",
  });
  await hook("completed");
  return result;
};

const tryAbortBeforeCommit = async <T>(
  input: ExecuteClaimedStorageMutationInput<T>,
  error: unknown,
) => {
  const rejection = await abortReasonFor(
    error,
    input.mutation,
    input.filesRoot,
  );
  if (!rejection) return null;
  try {
    const aborted = await rollBackAndAbort({
      mutation: input.mutation,
      filesRoot: input.filesRoot,
      leaseOwner: input.leaseOwner,
      leaseToken: input.leaseToken,
      rejection,
      error,
    });
    return aborted ? rejection : null;
  } catch (undoError) {
    // An ambiguous undo fails closed; anything else retries the whole attempt.
    await persistExecutionFailure({
      error: undoError,
      mutationId: input.mutation.id,
      leaseOwner: input.leaseOwner,
      leaseToken: input.leaseToken,
    });
    throw error;
  }
};

export const executeClaimedStorageMutation = async <T>(
  input: ExecuteClaimedStorageMutationInput<T>,
) => {
  const { mutation, leaseOwner, leaseToken } = input;
  let leaseFailure: unknown;
  const timer = startLeaseRenewal({
    mutationId: mutation.id,
    leaseOwner,
    leaseToken,
    onFailure: (error) => {
      leaseFailure = error;
    },
  });
  const hook = input.executionHook ?? (async () => undefined);
  try {
    return await executeStorageMutationPhases({
      ...input,
      hook,
      leaseFailure: () => leaseFailure,
    });
  } catch (error) {
    if (error instanceof StorageMutationAbruptInterruptionError) {
      throw error;
    }
    const rejection = await tryAbortBeforeCommit(input, error);
    if (rejection) throw rejection;
    await persistExecutionFailure({
      error,
      mutationId: mutation.id,
      leaseOwner,
      leaseToken,
    });
    throw error;
  } finally {
    clearInterval(timer);
  }
};

export const claimAndExecuteStorageMutation = async <T>({
  mutationId,
  filesRoot,
  leaseOwner,
  commitMetadata,
  resultJson,
  executionHook,
}: {
  mutationId: string;
  filesRoot: string;
  leaseOwner: string;
  commitMetadata: (tx: Db) => Promise<T>;
  resultJson?: (result: T) => JsonValue | undefined;
  executionHook?: StorageMutationExecutionHook;
}) => {
  const mutation = await claimStorageMutation({
    id: mutationId,
    leaseOwner,
  });
  if (!mutation) {
    throw new StorageMutationConflictError("STORAGE_MUTATION_IN_PROGRESS");
  }
  return executeClaimedStorageMutation({
    mutation,
    filesRoot,
    leaseOwner,
    leaseToken: mutation.leaseToken,
    commitMetadata,
    resultJson,
    executionHook,
  });
};

export const recoverStorageMutationCleanup = async ({
  mutationId,
  filesRoot,
  leaseOwner,
}: {
  mutationId: string;
  filesRoot: string;
  leaseOwner: string;
}) => {
  const mutation = await claimStorageMutationFinalization({
    id: mutationId,
    leaseOwner,
  });
  if (!mutation) return false;
  try {
    await applyStorageMutationSteps({
      mutation,
      filesRoot,
      leaseOwner,
      leaseToken: mutation.leaseToken,
      phase: "cleanup",
    });
    await completeStorageMutation({
      mutationId,
      leaseOwner,
      leaseToken: mutation.leaseToken,
      resultJson: resultJsonForCompletion(mutation, undefined),
      undone: storageReviewOutcomeOf(mutation.intentJson) === "undone",
    });
    return true;
  } catch (error) {
    await persistExecutionFailure({
      error,
      mutationId,
      leaseOwner,
      leaseToken: mutation.leaseToken,
    });
    throw error;
  }
};

export type StorageNodeUnsafeReason =
  | "shortcut_or_special_file"
  | "shortcut_inside"
  | "special_file_inside"
  | "unsafe_path"
  | "unreadable";

export type StorageNodeReport =
  | { state: "missing" }
  | { state: "unsafe"; reason: StorageNodeUnsafeReason }
  | {
      state: "file" | "directory";
      sizeBytes: bigint;
      fileCount: number;
      /** Files and folders in it, itself included: the rows a copy adds. */
      entryCount: number;
      /** Bytes of the longest path inside it, relative to it; 0 for a file. */
      deepestBytes: number;
      modifiedAt: Date;
      /** A folder tree with no file anywhere in it. */
      onlyFolders: boolean;
      /** Whether it is what the step captured; null when it captured nothing. */
      matches: boolean | null;
      /**
       * Device and inode, to tell one entry seen under two names; for a folder
       * also a stamp of every entry inside, so any change in it shows.
       */
      identity: string;
    };

const nodeMatchesStep = async (
  candidate: string,
  step: StorageMutationStep,
) => {
  if (!step.expectedChecksum && !step.treeManifestDigest) return null;
  try {
    await validateExpectedNode(candidate, step, false);
    return true;
  } catch (error) {
    if (error instanceof StorageMutationAmbiguityError) return false;
    throw error;
  }
};

const treeTotals = async (treeRoot: string, folderModifiedAt: bigint) => {
  let sizeBytes = 0n;
  let fileCount = 0;
  let modifiedAt = folderModifiedAt;
  let deepestBytes = 0;
  const entries = await readTreeStatEntries(treeRoot);
  for (const entry of entries) {
    deepestBytes = Math.max(deepestBytes, Buffer.byteLength(entry.relativeKey));
    if (entry.kind !== "file") continue;
    fileCount += 1;
    sizeBytes += entry.sizeBytes;
    const entryMs = entry.modifiedAtNs / 1_000_000n;
    if (entryMs > modifiedAt) modifiedAt = entryMs;
  }
  return {
    sizeBytes,
    fileCount,
    entryCount: entries.length + 1,
    deepestBytes,
    modifiedAt,
    stamp: `:${hashTreeStatEntries(entries)}`,
  };
};

const UNSAFE_REASONS: Array<[RegExp, StorageNodeUnsafeReason]> = [
  [/symbolic link/, "shortcut_inside"],
  [/unsupported node/, "special_file_inside"],
  [/escapes|outside|ancestor/, "unsafe_path"],
];

const unsafeReasonOf = (error: Error): StorageNodeUnsafeReason =>
  UNSAFE_REASONS.find(([pattern]) => pattern.test(error.message))?.[1] ??
  "unreadable";

/**
 * Reads what sits at a storage key without changing anything: its type, size,
 * file count, newest change, and whether every byte is what the step captured.
 * Shortcuts, special files and paths that leave the storage folder report as
 * unsafe instead of throwing.
 */
export const inspectStorageNode = async (
  filesRoot: string,
  storageKey: string,
  step?: StorageMutationStep | null,
): Promise<StorageNodeReport> => {
  try {
    const candidate = resolveMutationStoragePath(filesRoot, storageKey);
    await assertSafeStorageAncestors(filesRoot, candidate);
    const state = await pathState(candidate);
    if (!state.exists) return { state: "missing" };
    if (state.type === "other") {
      return { state: "unsafe", reason: "shortcut_or_special_file" };
    }
    const info = await lstat(candidate, { bigint: true });
    const totals =
      state.type === "directory"
        ? await treeTotals(candidate, info.mtimeMs)
        : {
            sizeBytes: state.size,
            fileCount: 1,
            entryCount: 1,
            deepestBytes: 0,
            modifiedAt: info.mtimeMs,
            stamp: "",
          };
    return {
      state: state.type,
      sizeBytes: totals.sizeBytes,
      fileCount: totals.fileCount,
      entryCount: totals.entryCount,
      deepestBytes: totals.deepestBytes,
      modifiedAt: new Date(Number(totals.modifiedAt)),
      onlyFolders: state.type === "directory" && totals.fileCount === 0,
      matches: step ? await nodeMatchesStep(candidate, step) : null,
      identity: `${info.dev}:${info.ino}${totals.stamp}`,
    };
  } catch (error) {
    if (error instanceof StorageMutationAmbiguityError) {
      return { state: "unsafe", reason: unsafeReasonOf(error) };
    }
    throw error;
  }
};

const readCapturedTreeEntries = async (treeRoot: string) => {
  const entries: CapturedTreeEntry[] = [];
  // One file at a time: a large leftover folder must not exhaust file handles.
  for (const entry of await readTreeStatEntries(treeRoot)) {
    entries.push(
      entry.kind === "directory"
        ? entry
        : {
            kind: "file",
            relativeKey: entry.relativeKey,
            sizeBytes: entry.sizeBytes,
            checksum: await computeFileSha256(
              path.join(treeRoot, ...entry.relativeKey.split("/")),
            ),
          },
    );
  }
  return entries;
};

export type CapturedStorageNode =
  | { type: "file"; sizeBytes: bigint; checksum: string }
  | {
      type: "directory";
      entries: CapturedTreeEntry[];
      treeManifestDigest: string;
    };

/**
 * Reads every byte of a file or folder so a step can move exactly this and
 * the metadata can describe it. Execution checks the same fingerprint again
 * right before it acts.
 */
export const captureStorageNode = async (
  filesRoot: string,
  storageKey: string,
): Promise<CapturedStorageNode> => {
  const candidate = resolveMutationStoragePath(filesRoot, storageKey);
  await assertSafeStorageAncestors(filesRoot, candidate);
  const state = await pathState(candidate);
  if (state.exists && state.type === "file") {
    return {
      type: "file",
      checksum: await computeFileSha256(candidate),
      sizeBytes: (await lstat(candidate, { bigint: true })).size,
    };
  }
  if (state.exists && state.type === "directory") {
    const entries = await readCapturedTreeEntries(candidate);
    return {
      type: "directory",
      entries,
      treeManifestDigest: calculateCapturedTreeManifestDigest(entries),
    };
  }
  throw new StorageMutationAmbiguityError(
    "Item to capture is missing or unsupported.",
  );
};

/** Whether a storage key names nothing yet, for picking an unused name. */
export const storageKeyIsFree = async (filesRoot: string, storageKey: string) =>
  !(await pathState(resolveMutationStoragePath(filesRoot, storageKey))).exists;
