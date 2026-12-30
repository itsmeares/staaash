import { createReadStream, createWriteStream } from "node:fs";
import { lstat, readdir, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { createInterface } from "node:readline";
import { finished } from "node:stream/promises";

import { TZDate } from "@date-fns/tz";
import { format } from "date-fns";

import { LOCKED_FOLDER_NAME } from "@staaash/config/file-names";
import { backupKeepFreeBytes } from "@staaash/db/backups";
import {
  resolveMutationStoragePath,
  syncFile,
} from "@staaash/db/storage-mutation-executor";

import { requireFiles } from "../files-folder.js";
import {
  bytesOnlyIn,
  folderMaker,
  openContents,
  type Contents,
} from "./contents.js";
import {
  hasMoved,
  markDamaged,
  readAgain,
  repairFile,
  type DamagedFile,
} from "./damaged-files.js";
import {
  backupPaths,
  clearLeftovers,
  deleteBackup,
  finishBackup,
  incomingFolder,
  listBackups,
  readSpace,
  startBackup,
  type Backup,
  type Drive,
} from "./drives.js";
import {
  isBeingMoved,
  listStoredItems,
  wasTriedAgain,
  withBackupSnapshot,
  type BackupSnapshot,
  type StoredItem,
} from "./snapshot.js";

const COPIES_AT_ONCE = 4;
const MAX_LISTED_PROBLEMS = 100;
// A drive in heavy use gets new files while the last ones copy. Each round is
// smaller, and what is left after these is copied with the database frozen.
const ROUNDS_BEFORE_FREEZE = 3;
const SNAPSHOT_ATTEMPTS = 5;
/**
 * Every copy on the drive is read again once in this many backups, and so is
 * every file on the main disk.
 */
const CHECK_PARTS = 28;

/** A file moved or was replaced between freezing the database and copying it. */
class ItemMovedError extends Error {}

export type ListedFile = { key: string; checksum: string; size: number };

const parseLine = (backup: Backup, line: string) => {
  try {
    const file = JSON.parse(line) as ListedFile;
    // A list that was changed must not reach files outside of the backup.
    resolveMutationStoragePath(backupPaths(backup.folder).library, file.key);
    return file;
  } catch {
    // The error itself quotes the line, and with it a file name.
    throw new Error(
      `The list of files in the backup ${backup.name} is damaged. Move that folder off the drive, then back up again.`,
    );
  }
};

// shortcut: every checksum on the drive is in memory, about 200 bytes per file.
// Merge sorted lists instead if drives reach many millions of files.
export const eachListedFile = async (
  backup: Backup,
  use: (file: ListedFile) => void,
) => {
  const input = createReadStream(backupPaths(backup.folder).fileList);
  try {
    for await (const line of createInterface({ input }))
      use(parseLine(backup, line));
  } finally {
    // Left open, a damaged list could not be moved off the drive.
    input.destroy();
  }
};

const readContents = async (backup: Backup) => {
  const { library } = backupPaths(backup.folder);
  const contents = new Map<string, string>();
  await eachListedFile(backup, ({ key, checksum }) => {
    contents.set(checksum, path.join(library, ...key.split("/")));
  });
  return contents;
};

/**
 * What the backups take on the drive together, for the admin page.
 * shortcut: each content counts once, also the few that `linkTo` had to write
 * again because they have too many names. Count inodes if those are ever large.
 */
export const measureBackups = async (backups: Backup[]) => {
  const sizes = new Map<string, number>();
  let bytes = 0;
  for (const backup of backups) {
    await eachListedFile(backup, ({ checksum, size }) => {
      sizes.set(checksum, size);
    });
    bytes += (await stat(backupPaths(backup.folder).database)).size;
  }
  for (const size of sizes.values()) bytes += size;
  return BigInt(bytes);
};

export const inParallel = async <T>(
  items: T[],
  work: (item: T) => Promise<unknown>,
) => {
  const queue = items.values();
  let failed = false;
  // Settled, not raced: nothing may still write once this returns.
  const results = await Promise.allSettled(
    Array.from({ length: COPIES_AT_ONCE }, async () => {
      for (const item of queue) {
        if (failed) return;
        await work(item).catch((error: unknown) => {
          failed = true;
          throw error;
        });
      }
    }),
  );
  for (const result of results)
    if (result.status === "rejected") throw result.reason;
};

export const inGigabytes = (bytes: bigint) =>
  `${(Number(bytes) / 1024 ** 3).toFixed(1)} GB`;

const bytesToCopy = (items: StoredItem[], contents: Contents) => {
  const counted = new Set<string>();
  let bytes = 0n;
  for (const { checksum, sizeBytes, missing } of items) {
    if (missing) continue;
    if (checksum) {
      if (contents.has(checksum) || counted.has(checksum)) continue;
      counted.add(checksum);
    }
    bytes += sizeBytes;
  }
  return bytes;
};

/** Deletes the oldest backups when the next one would not fit without it. */
const makeRoom = async (
  drive: Drive,
  backups: Backup[],
  neededBytes: bigint,
  signal: AbortSignal,
) => {
  const { freeBytes, totalBytes } = await readSpace(drive.folder);
  const keptFreeBytes = backupKeepFreeBytes(totalBytes);
  const missingBytes = neededBytes + keptFreeBytes - freeBytes;
  if (missingBytes <= 0n) return backups;
  // Worked out before anything is deleted: history is not thrown away for a
  // backup that would not fit anyway. The newest one always stays.
  for (let left = backups.length - 1; left >= 1; left -= 1) {
    const leaving = backups.slice(left);
    const freed = await bytesOnlyIn(leaving.map(({ folder }) => folder));
    if (freed < missingBytes) continue;
    for (const backup of [...leaving].reverse()) {
      signal.throwIfAborted();
      await deleteBackup(drive, backup);
    }
    return backups.slice(0, left);
  }
  throw new Error(
    `This drive is too full. The backup needs ${inGigabytes(neededBytes)} and ${inGigabytes(keptFreeBytes)} has to stay free, but only ${inGigabytes(freeBytes)} is free.`,
  );
};

type Run = {
  drive: Drive;
  filesRoot: string;
  signal: AbortSignal;
  contents: Contents;
  copiedBytes: number;
  onProgress: () => void;
};

/** Copies one stored file, and returns its real checksum, or null if it is gone. */
const copyItem = async (run: Run, storageKey: string) => {
  try {
    const source = resolveMutationStoragePath(run.filesRoot, storageKey);
    if (!(await lstat(source)).isFile()) return null;
    const copied = await run.contents.add(source, run.signal);
    run.copiedBytes += copied.sizeBytes;
    run.onProgress();
    return copied;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
};

/** Brings over what the drive does not have yet, while the drive is in use. */
const copyNewContents = async (run: Run) => {
  for (let round = 0; round < ROUNDS_BEFORE_FREEZE; round += 1) {
    const started = new Set<string>();
    const waiting = (await listStoredItems()).filter(
      ({ checksum, missing }) => {
        if (missing || !checksum) return false;
        if (run.contents.has(checksum) || started.has(checksum)) return false;
        started.add(checksum);
        return true;
      },
    );
    if (!waiting.length) return;
    // A file that moved since the list was read is found in the next round.
    await inParallel(waiting, async ({ storageKey }) => {
      run.signal.throwIfAborted();
      await copyItem(run, storageKey);
    });
  }
};

/** The owner reads these, and must not learn the names in someone's Locked. */
const labelOf = ({ locked, storageKey }: StoredItem) =>
  locked ? "Locked item" : storageKey;

const partOf = (checksum: string) =>
  parseInt(checksum.slice(0, 8), 16) % CHECK_PARTS;

/** Reads a part of the drive's copies again, so a failing disk is noticed. */
const checkOldCopies = async (run: Run, items: StoredItem[], part: number) => {
  const checked = new Set<string>();
  const problems: string[] = [];
  for (const item of items) {
    const { checksum } = item;
    if (!checksum || checked.has(checksum)) continue;
    if (partOf(checksum) !== part) continue;
    if (!run.contents.has(checksum)) continue;
    checked.add(checksum);
    run.signal.throwIfAborted();
    // Dropped, so this backup copies the file from the drive again.
    if (await run.contents.isIntact(checksum, run.signal)) continue;
    run.contents.drop(checksum);
    problems.push(`Damaged in older backups, copied again: ${labelOf(item)}`);
  }
  return problems;
};

/**
 * What a change that stopped halfway left at the paths of its steps. No row
 * says where its files are by now, and the next try may not look again, so a
 * restore has to put them back exactly there.
 */
const findUnsettledItems = async (
  filesRoot: string,
  storageKeys: Set<string>,
) => {
  const found = new Map<string, StoredItem>();
  const folderKeys: string[] = [];
  const visit = async (storageKey: string): Promise<void> => {
    const item = resolveMutationStoragePath(filesRoot, storageKey);
    // Only a path that is not there may be left out.
    const info = await lstat(item).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT" || error.code === "ENOTDIR") return null;
      throw error;
    });
    if (info?.isDirectory()) {
      folderKeys.push(storageKey);
      for (const name of await readdir(item))
        await visit(path.posix.join(storageKey, name));
    } else if (info?.isFile())
      found.set(storageKey, {
        storageKey,
        checksum: null,
        sizeBytes: BigInt(info.size),
        missing: false,
        damaged: false,
        locked: storageKey.split("/").includes(LOCKED_FOLDER_NAME),
        unlisted: true,
      });
  };
  for (const storageKey of storageKeys) await visit(storageKey);
  return { files: [...found.values()], folderKeys };
};

/** The bytes went bad by themselves: a program that saves a file dates it. */
const isUntouched = async (file: string, copy: string) => {
  const [now, saved] = await Promise.all([lstat(file), lstat(copy)]);
  return now.size === saved.size && Math.abs(now.mtimeMs - saved.mtimeMs) < 2;
};

/** A file someone changed on the disk is left for its owner to decide. */
const repairFromDrive = async (run: Run, damaged: DamagedFile) => {
  const copy = run.contents.pathOf(damaged.checksum);
  if (!copy) return false;
  try {
    const file = resolveMutationStoragePath(run.filesRoot, damaged.storageKey);
    if (!(await isUntouched(file, copy))) return false;
    return await repairFile({ ...run, damaged, copy });
  } catch (error) {
    run.signal.throwIfAborted();
    // It stays marked, and the backup itself can go on.
    console.warn("[worker] Could not repair a damaged file.", { error });
    return false;
  }
};

/** Reads one file again, repairs it if it can, and says what was wrong. */
const checkMainFile = async (run: Run, item: StoredItem, checksum: string) => {
  const { storageKey, damaged } = item;
  let found;
  try {
    found = await readAgain(run, { storageKey, checksum, damaged });
  } catch (error) {
    run.signal.throwIfAborted();
    if (!(error as NodeJS.ErrnoException).syscall) throw error;
    // The drive has its content, so the backup itself can go on.
    return `Can't be read on your drive: ${labelOf(item)}`;
  }
  if (found === checksum || found === undefined) return;
  if (found === null) return `Missing on your drive: ${labelOf(item)}`;
  const file = { storageKey, checksum, foundChecksum: found };
  return (await repairFromDrive(run, file))
    ? `Damaged on your drive, repaired from the backup: ${labelOf(item)}`
    : `Damaged on your drive: ${labelOf(item)}`;
};

/**
 * Reads a part of the files again that the drive already holds, so one that
 * went bad is noticed while the drive still has a good copy of it. Files found
 * damaged before are always read, because they may have been put right.
 */
const checkMainFiles = async (run: Run, items: StoredItem[], part: number) => {
  const problems: string[] = [];
  for (const item of items) {
    const { checksum, missing, damaged } = item;
    if (!checksum || missing) continue;
    if (!damaged && (partOf(checksum) !== part || !run.contents.has(checksum)))
      continue;
    run.signal.throwIfAborted();
    const problem = await checkMainFile(run, item, checksum);
    if (problem) problems.push(problem);
  }
  if (problems.length) await requireFiles(run.filesRoot);
  return problems;
};

/** Copies a file the way the frozen database has it, or says what is wrong. */
const copyFrozen = async (
  run: Run,
  item: StoredItem,
  unsettled: BackupSnapshot["unsettled"],
  problems: string[],
) => {
  const copied = item.missing ? null : await copyItem(run, item.storageKey);
  if (copied && (item.unlisted || copied.checksum === item.checksum))
    return copied;
  // Moved away, or replaced: the frozen file is an older version by now. Asked
  // in this order, a change that ends in between shows up in the second answer.
  if (
    !item.missing &&
    ((await isBeingMoved(item.storageKey, unsettled)) || (await hasMoved(item)))
  )
    throw new ItemMovedError();
  // An older file, from before checksums were kept.
  if (copied && !item.checksum) return copied;
  // Damaged bytes are all there is, so they are kept.
  if (copied) await markDamaged(item.storageKey, item.checksum!, true);
  problems.push(
    `${copied ? "Damaged" : "Missing"} on your drive: ${labelOf(item)}`,
  );
  return copied;
};

const writeLibrary = async (
  run: Run,
  { items, folderKeys, unsettled, isChanging }: BackupSnapshot,
  folder: string,
) => {
  const { library, fileList } = backupPaths(folder);
  const folders = folderMaker();
  const list = createWriteStream(fileList);
  const listDone = finished(list);
  // Read at the end. Until then a full drive must not crash the worker.
  listDone.catch(() => undefined);
  const problems: string[] = [];
  let fileCount = 0;
  let sizeBytes = 0;
  const unsettledKeys = new Set(unsettled.map(({ key }) => key));
  const isUnsettled = (storageKey: string): boolean =>
    unsettledKeys.has(storageKey) ||
    (storageKey.includes("/") && isUnsettled(path.posix.dirname(storageKey)));
  /** Returns the checksum of what it wrote. */
  const save = async (item: StoredItem): Promise<string | undefined> => {
    run.signal.throwIfAborted();
    let checksum = item.checksum;
    let size = Number(item.sizeBytes);
    if (!checksum || !run.contents.has(checksum)) {
      const copied = await copyFrozen(run, item, unsettled, problems);
      if (!copied) return;
      checksum = copied.checksum;
      size = copied.sizeBytes;
    }
    const target = resolveMutationStoragePath(library, item.storageKey);
    await folders.make(path.dirname(target));
    if (!(await run.contents.linkTo(checksum, target, run.signal))) {
      run.contents.drop(checksum);
      return save(item);
    }
    list.write(
      `${JSON.stringify({ key: item.storageKey, checksum, size } satisfies ListedFile)}\n`,
    );
    fileCount += 1;
    sizeBytes += size;
    return checksum;
  };
  try {
    // It began between the last look and the frozen moment.
    if (isChanging) throw new ItemMovedError();
    await folders.make(library);
    const left = await findUnsettledItems(run.filesRoot, unsettledKeys);
    // Empty folders too: moving one later needs it on the disk.
    for (const key of [
      ...folderKeys.filter((folderKey) => !isUnsettled(folderKey)),
      ...left.folderKeys,
    ])
      await folders.make(resolveMutationStoragePath(library, key));
    const onDisk = new Set(left.files.map(({ storageKey }) => storageKey));
    const checksumsOnDisk = new Set<string | null | undefined>();
    await inParallel(left.files, async (item) => {
      checksumsOnDisk.add(await save(item));
    });
    // A retry may have moved a file from a path not yet looked at to one that
    // was, and then it is in neither.
    if (await wasTriedAgain(unsettled)) throw new ItemMovedError();
    await inParallel(
      items.filter(
        ({ storageKey, checksum }) =>
          !isUnsettled(storageKey) ||
          // Not where its row says, and not where the change could have put it.
          (!onDisk.has(storageKey) && !checksumsOnDisk.has(checksum)),
      ),
      save,
    );
    if (problems.length) await requireFiles(run.filesRoot);
  } catch (error) {
    list.destroy();
    await listDone.catch(() => undefined);
    throw error;
  }

  list.end();
  await listDone;
  await syncFile(fileList);
  return { folders, library, fileCount, sizeBytes, problems };
};

const nameFor = (date: Date, timeZone: string, taken: Set<string>) => {
  const name = format(new TZDate(date, timeZone), "yyyy-MM-dd_HH-mm-ss");
  // The same clock time comes twice when summer time ends.
  let unused = name;
  for (let count = 2; taken.has(unused); count += 1)
    unused = `${name}_${count}`;
  return unused;
};

export const backUpToDrive = async ({
  drive,
  filesRoot,
  readKeep,
  timeZone,
  appVersion,
  signal,
  onProgress = () => {},
}: {
  drive: Drive;
  filesRoot: string;
  /** How many to keep. Asked at the end: a run can take hours. */
  readKeep: () => Promise<number>;
  timeZone: string;
  appVersion: string | null;
  signal: AbortSignal;
  onProgress?: (copiedBytes: number, totalBytes: number) => void;
}) => {
  await clearLeftovers(drive);
  let backups = await listBackups(drive);
  const contents = await openContents(
    incomingFolder(drive),
    backups[0] ? await readContents(backups[0]) : new Map(),
  );
  let totalBytes = 0;
  const run: Run = {
    drive,
    filesRoot,
    signal,
    contents,
    copiedBytes: 0,
    onProgress: () => onProgress(run.copiedBytes, totalBytes),
  };

  const items = await listStoredItems();
  const checkedPart = backups[0]
    ? (backups[0].checkedPart + 1) % CHECK_PARTS
    : 0;
  const damagedCopies = await checkOldCopies(run, items, checkedPart);
  const damagedFiles = await checkMainFiles(run, items, checkedPart);
  // Listed again: a repair keeps the damaged bytes as an older version.
  const neededBytes = bytesToCopy(await listStoredItems(), contents);
  totalBytes = Number(neededBytes);
  // The database is written later. The last one says about how big it gets.
  const databaseBytes = backups[0]
    ? (await stat(backupPaths(backups[0].folder).database)).size
    : 0;
  backups = await makeRoom(
    drive,
    backups,
    neededBytes + BigInt(databaseBytes),
    signal,
  );
  run.onProgress();
  await copyNewContents(run);

  for (let attempt = 1; ; attempt += 1) {
    const unfinished = await startBackup(drive);
    try {
      await withBackupSnapshot(async (snapshot) => {
        const written = await writeLibrary(run, snapshot, unfinished);
        const { database } = backupPaths(unfinished);
        // It holds password hashes, so only the account Staaash runs as reads it.
        await writeFile(database, "", { mode: 0o600 });
        await snapshot.dumpDatabase(database, signal);
        await syncFile(database);
        await written.folders.flush();
        signal.throwIfAborted();
        const finishedAt = new Date();
        await finishBackup(
          drive,
          unfinished,
          nameFor(finishedAt, timeZone, new Set(await readdir(drive.folder))),
          {
            finishedAt,
            appVersion,
            fileCount: written.fileCount,
            sizeBytes: written.sizeBytes,
            addedBytes: contents.addedBytes(),
            checkedPart,
            // One that is damaged and new to the drive is found twice.
            problems: [
              ...new Set([
                ...written.problems,
                ...damagedFiles,
                ...damagedCopies,
              ]),
            ].slice(0, MAX_LISTED_PROBLEMS),
          },
        );
      }, signal);
      break;
    } catch (error) {
      if (!(error instanceof ItemMovedError) || attempt === SNAPSHOT_ATTEMPTS)
        throw error;
    }
  }

  // Only after the new one is complete.
  const all = await listBackups(drive);
  const keep = Math.max(1, await readKeep());
  for (const backup of all.slice(keep).reverse())
    // Stopped by the owner: nothing is deleted any more.
    if (!signal.aborted) await deleteBackup(drive, backup);
  return all.slice(0, keep);
};
