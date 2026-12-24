import { randomUUID } from "node:crypto";
import { lstat, mkdir, readdir, rename, rm, stat } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { compareSemanticVersions } from "@staaash/config";
import {
  isFilesFolderThere,
  reserveFilesFolder,
} from "@staaash/db/files-folder";
import { refillDatabase, runMigrations } from "@staaash/db/migrate";
import {
  finishRestore,
  forgetRestore,
  isInUse,
  readRestore,
  updateRestore,
  type Restore,
} from "@staaash/db/restores";
import {
  resolveMutationStoragePath,
  syncDirectory,
} from "@staaash/db/storage-mutation-executor";

import { getErrorMessage } from "../job-context.js";
import { resolveWorkerVersion } from "../runtime-version.js";
import {
  writeHeartbeat,
  type WorkerStoragePaths,
} from "../storage-maintenance.js";
import { copyWithChecksum, folderMaker } from "./contents.js";
import {
  backupPaths,
  listBackups,
  listDrives,
  readSpace,
  type Backup,
} from "./drives.js";
import {
  eachListedFile,
  inGigabytes,
  inParallel,
  type ListedFile,
} from "./run.js";
import { pgEnvironment, runPostgresTool } from "./snapshot.js";

const WAIT_MS = 1_000;
const DATABASE_WAIT_MS = 3_000;
const PROGRESS_EVERY_MS = 1_000;
const HEARTBEAT_EVERY_MS = 30_000;
const FILE_MODE = 0o666;

class RestoreCancelledError extends Error {}
/** Its message is for the restore page, which anyone can open. */
class PlainError extends Error {}

const orNullWhenGone = <T>(work: Promise<T>) =>
  work.catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  });

const restoreFolders = ({ tmpRoot }: WorkerStoragePaths) => {
  const root = path.join(tmpRoot, "restore");
  return {
    root,
    /** Files wait here until all of them are back and the database is too. */
    waiting: path.join(root, "library"),
    /** Copies that are not complete yet. */
    parts: path.join(root, "parts"),
  };
};

const findBackup = async ({ drive, backup }: Restore) => {
  const found = (await listDrives()).find(({ name }) => name === drive);
  const backups = found && (await orNullWhenGone(listBackups(found)));
  const wanted = backups?.find(({ name }) => name === backup);
  if (!wanted)
    throw new PlainError(
      `The backup is not on ${drive}. Plug the drive in, then restart the Staaash worker.`,
    );
  const version = resolveWorkerVersion();
  if (
    version &&
    wanted.appVersion &&
    compareSemanticVersions(wanted.appVersion, version) > 0
  )
    throw new PlainError(
      `Staaash ${wanted.appVersion} made this backup, and this is ${version}. Update Staaash first.`,
    );
  return wanted;
};

const holdsFiles = async (folder: string): Promise<boolean> => {
  const entries = await orNullWhenGone(
    readdir(folder, { withFileTypes: true }),
  );
  for (const entry of entries ?? [])
    if (
      !entry.isDirectory() ||
      (await holdsFiles(path.join(folder, entry.name)))
    )
      return true;
  return false;
};

/** An old drive's files may be all that is left of it, so none is replaced. */
const refuseUsedFolder = async (filesRoot: string) => {
  for (const name of ["files", ".trash", "versions"])
    if (await holdsFiles(path.join(filesRoot, name)))
      throw new PlainError(
        "There are files in the folder of this Staaash already. Restore into an empty folder, so none of them is replaced.",
      );
};

const copyFiles = async ({
  backup,
  damagedFiles,
  storagePaths,
  signal,
  report,
}: {
  backup: Backup;
  damagedFiles: number;
  storagePaths: WorkerStoragePaths;
  signal: AbortSignal;
  report: (
    progress: Pick<
      Restore,
      "copiedBytes" | "totalBytes" | "damagedFiles" | "missingFiles"
    >,
  ) => Promise<void>;
}) => {
  const { library } = backupPaths(backup.folder);
  const { waiting, parts } = restoreFolders(storagePaths);
  await refuseUsedFolder(storagePaths.filesRoot);

  const files: ListedFile[] = [];
  await eachListedFile(backup, (file) => files.push(file));
  const progress = {
    copiedBytes: 0,
    totalBytes: files.reduce((sum, { size }) => sum + size, 0),
    damagedFiles,
    missingFiles: 0,
  };

  // A file gets its name only after its bytes are flushed and compared, so
  // what a stopped restore left here is good.
  const left: ListedFile[] = [];
  for (const file of files) {
    const copy = await orNullWhenGone(
      lstat(resolveMutationStoragePath(waiting, file.key)),
    );
    if (copy) progress.copiedBytes += file.size;
    else left.push(file);
  }
  await rm(parts, { recursive: true, force: true });
  await mkdir(parts, { recursive: true });
  const neededBytes = BigInt(progress.totalBytes - progress.copiedBytes);
  const { freeBytes } = await readSpace(parts);
  if (neededBytes > freeBytes)
    throw new PlainError(
      `The disk for your files is too small. The backup needs ${inGigabytes(neededBytes)} more, and only ${inGigabytes(freeBytes)} is free.`,
    );
  await report(progress);

  const folders = folderMaker();
  let reportedAt = Date.now();
  const copy = async ({ key, checksum, size }: ListedFile) => {
    signal.throwIfAborted();
    const target = resolveMutationStoragePath(waiting, key);
    const part = path.join(parts, randomUUID());
    await folders.make(path.dirname(target));
    const copied = await orNullWhenGone(
      copyWithChecksum(
        resolveMutationStoragePath(library, key),
        part,
        signal,
        FILE_MODE,
      ),
    );
    if (!copied) {
      // The whole drive going away looks the same.
      await stat(backupPaths(backup.folder).fileList);
      progress.missingFiles += 1;
      console.warn("[worker] Not in the backup.", { file: key });
    } else {
      // Its bytes are all there is, so they still come back.
      if (copied.checksum !== checksum) {
        progress.damagedFiles += 1;
        console.warn("[worker] Damaged in the backup.", { file: key });
      }
      await rename(part, target);
    }
    progress.copiedBytes += size;
    if (Date.now() - reportedAt < PROGRESS_EVERY_MS) return;
    reportedAt = Date.now();
    await report(progress);
  };
  await inParallel(left, copy);

  // The empty folders too.
  const makeFolders = async (from: string, to: string): Promise<void> => {
    await folders.make(to);
    for (const entry of await readdir(from, { withFileTypes: true }))
      if (entry.isDirectory())
        await makeFolders(
          path.join(from, entry.name),
          path.join(to, entry.name),
        );
  };
  await makeFolders(library, waiting);
  await folders.flush();
  // The folders above too: once the database is back, a missing `waiting`
  // means that all files were moved.
  const { filesRoot, tmpRoot } = storagePaths;
  for (const folder of [path.dirname(waiting), tmpRoot, filesRoot])
    await syncDirectory(folder);
  await reserveFilesFolder(filesRoot);
  await report(progress);
};

/** Moves everything in `from` to where it belongs. Nothing is replaced. */
const moveInto = async (from: string, to: string): Promise<void> => {
  await mkdir(to, { recursive: true });
  for (const entry of await readdir(from, { withFileTypes: true })) {
    const source = path.join(from, entry.name);
    const target = path.join(to, entry.name);
    const there = await orNullWhenGone(lstat(target));
    if (!there) await rename(source, target);
    else if (entry.isDirectory() && there.isDirectory())
      await moveInto(source, target);
    else throw new Error(`Something else is already at ${target}.`);
  }
  await syncDirectory(to);
};

const runRestore = async (
  asked: Restore,
  storagePaths: WorkerStoragePaths,
  signal: AbortSignal,
) => {
  const databaseUrl = process.env.DATABASE_URL!;
  // The database comes back in one piece, so an owner in it means it is done.
  if (!(await isInUse())) {
    const backup = await findBackup(asked);
    await updateRestore({ step: "copying" });
    await copyFiles({
      backup,
      damagedFiles: asked.damagedFiles,
      storagePaths,
      signal,
      report: async (progress) => {
        if ((await updateRestore(progress))?.cancelled)
          throw new RestoreCancelledError();
      },
    });
    const { database } = backupPaths(backup.folder);
    // Asked first: the empty tables are only dropped for a dump that opens.
    await runPostgresTool("pg_restore", ["--list", database], signal);
    if ((await updateRestore({ step: "database" }))?.cancelled)
      throw new RestoreCancelledError();
    await refillDatabase(databaseUrl, isInUse, () =>
      runPostgresTool(
        "pg_restore",
        [
          "--single-transaction",
          "--exit-on-error",
          "--no-owner",
          "--no-privileges",
          `--dbname=${pgEnvironment().PGDATABASE}`,
          database,
        ],
        signal,
      ),
    );
  }
  await updateRestore({ step: "finishing" });
  // A backup of an older Staaash has older tables.
  await runMigrations(databaseUrl);
  // Without its disk, `waiting` is missing too, as if all files were moved.
  if (!(await isFilesFolderThere(storagePaths.filesRoot)))
    throw new PlainError(
      "The disk for your files is not connected. Connect it, then restart Staaash.",
    );
  const { root, waiting } = restoreFolders(storagePaths);
  if (await orNullWhenGone(stat(waiting)))
    await moveInto(waiting, storagePaths.filesRoot);
  await rm(root, { recursive: true, force: true });
  await finishRestore();
};

const PLAIN_ERRORS: Record<string, string> = {
  ENOSPC: "The disk for your files is full.",
  EDQUOT: "The disk for your files is full.",
  EACCES: "Staaash is not allowed to read the backup or to write your files.",
  EPERM: "Staaash is not allowed to read the backup or to write your files.",
  EROFS: "The disk for your files can only be read.",
  EIO: "The backup drive stopped answering. It may be unplugged or failing.",
  ENODEV: "The backup drive stopped answering. It may be unplugged or failing.",
  ENOENT: "The backup drive is gone. Plug it in, then try again.",
};

const explain = (error: unknown) =>
  error instanceof PlainError
    ? error.message
    : (PLAIN_ERRORS[(error as NodeJS.ErrnoException).code ?? ""] ??
      "Something went wrong. The log of the Staaash worker says what.");

/** Waits for a database that is still starting, like the migrations do. */
const readRestoreWhenUp = async (signal: AbortSignal) => {
  for (;;) {
    try {
      return await readRestore();
    } catch (error) {
      console.info("[worker] Waiting for the database.", {
        reason: getErrorMessage(error),
      });
      await delay(DATABASE_WAIT_MS, undefined, { signal });
    }
  }
};

/**
 * Puts a backup back when one was asked for. Nothing else of the worker runs
 * while it does, and the web server answers nothing but the restore page.
 */
export const restoreIfAsked = async (
  storagePaths: WorkerStoragePaths,
  signal: AbortSignal,
) => {
  const heartbeat = setInterval(() => {
    void writeHeartbeat(storagePaths.heartbeatPath).catch(() => undefined);
  }, HEARTBEAT_EVERY_MS);
  try {
    // A restart is a new try: an unplugged drive needs one to be seen again.
    let isNewTry = true;
    for (;;) {
      const asked = await readRestoreWhenUp(signal);
      if (!asked) return;
      if (asked.cancelled && !(await isInUse())) {
        await rm(restoreFolders(storagePaths).root, {
          recursive: true,
          force: true,
        });
        // A database step that failed had dropped the empty tables.
        await runMigrations(process.env.DATABASE_URL!);
        await forgetRestore();
        return;
      }
      if (asked.error !== null && !isNewTry) {
        await delay(WAIT_MS, undefined, { signal });
        continue;
      }
      isNewTry = false;
      console.info("[worker] Restoring a backup.", {
        drive: asked.drive,
        backup: asked.backup,
      });
      try {
        await updateRestore({ error: null });
        await runRestore(asked, storagePaths, signal);
        console.info("[worker] The backup is restored.");
      } catch (error) {
        signal.throwIfAborted();
        if (error instanceof RestoreCancelledError) continue;
        console.error("[worker] The restore stopped.", error);
        await updateRestore({ error: explain(error) });
      }
    }
  } finally {
    clearInterval(heartbeat);
  }
};
