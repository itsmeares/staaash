import { randomUUID } from "node:crypto";
import { lstat, open, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";

import { getDb, sql } from "./client";
import {
  resolveMutationStoragePath,
  syncDirectory,
  syncFile,
} from "./storage-mutation-executor";

/**
 * Marks the files folder with an ID the database knows too. A disk that is not
 * mounted leaves an empty folder in its place, which has no mark.
 */
const MARKER = ".staaash";
const SAMPLE_SIZE = 100;

/** The disk is there, but Staaash's user may not use it. Health explains it. */
const isRefused = (error: unknown) =>
  ["EACCES", "EPERM"].includes((error as NodeJS.ErrnoException).code ?? "");

const markerPath = (filesRoot: string) => path.join(filesRoot, MARKER);

const readMarker = async (filesRoot: string) =>
  (await readFile(markerPath(filesRoot), "utf8")).trim();

const writeMarker = async (filesRoot: string, id: string) => {
  const draft = `${markerPath(filesRoot)}.new`;
  await writeFile(draft, id && `${id}\n`);
  await syncFile(draft);
  await rename(draft, markerPath(filesRoot));
  await syncDirectory(filesRoot);
};

/**
 * Throws when the disk only allows reading. After an error ext4 can stop
 * writing and still say it is writable, but it refuses this. Nothing is
 * written, so a sleeping disk stays asleep.
 */
export const assertFilesFolderNotReadOnly = async (filesRoot: string) => {
  try {
    await (await open(markerPath(filesRoot), "r+")).close();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EROFS") throw error;
  }
};

/** Says yes to this folder before the database that will know its ID is there. */
export const reserveFilesFolder = (filesRoot: string) =>
  writeMarker(filesRoot, "");

/** Makes this folder the one that belongs to this Staaash. */
export const claimFilesFolder = (filesRoot: string) =>
  getDb()
    .transaction()
    .execute(async (tx) => {
      // The web server and the worker can both get here first.
      const instance = await tx
        .selectFrom("Instance")
        .select("filesFolderId")
        .where("id", "=", "singleton")
        .forUpdate()
        .executeTakeFirst();
      if (!instance) return;
      const id =
        instance.filesFolderId ||
        (await readMarker(filesRoot).catch(() => "")) ||
        randomUUID();
      await writeMarker(filesRoot, id);
      await tx
        .updateTable("Instance")
        .set({ filesFolderId: id })
        .where("id", "=", "singleton")
        .execute();
    });

/**
 * Where a file is when a crash stopped its move between the disk and the
 * database: recovery finishes the move, but only once the folder is known.
 */
const readHalfDoneMoves = async () => {
  const moves = await getDb()
    .selectFrom("StorageMutationStep as step")
    .innerJoin("StorageMutation as mutation", "mutation.id", "step.mutationId")
    .select(["step.sourceKey", "step.targetKey"])
    .where("step.action", "=", "rename")
    .where("mutation.metadataCommittedAt", "is", null)
    .where("mutation.status", "!=", "aborted")
    .execute();
  return (key: string) =>
    moves.flatMap(({ sourceKey, targetKey }) =>
      sourceKey &&
      targetKey &&
      (key === sourceKey || key.startsWith(`${sourceKey}/`))
        ? [targetKey + key.slice(sourceKey.length)]
        : [],
    );
};

/**
 * Whether at least half of a sample of the known files is here. Files marked
 * missing count too: a missing disk is what may have marked them.
 */
const holdsKnownFiles = async (filesRoot: string) => {
  const files = await getDb()
    .selectFrom("File")
    .select("storageKey")
    .orderBy(sql`random()`)
    .limit(SAMPLE_SIZE)
    .execute();
  if (!files.length) return null;
  const isHere = (key: string) =>
    lstat(resolveMutationStoragePath(filesRoot, key)).then(
      () => true,
      isRefused,
    );
  const movedTo = await readHalfDoneMoves();
  const found = await Promise.all(
    files.map(async ({ storageKey }) =>
      (
        await Promise.all([storageKey, ...movedTo(storageKey)].map(isHere))
      ).includes(true),
    ),
  );
  return found.filter(Boolean).length * 2 >= files.length;
};

/**
 * Whether the files folder is this Staaash's own. Marks it when it has no mark
 * yet and the known files are in it, or when the owner left an empty mark to
 * say so. Before setup every folder is fine.
 */
export const isFilesFolderThere = async (filesRoot: string) => {
  const instance = await getDb()
    .selectFrom("Instance")
    .select("filesFolderId")
    .where("id", "=", "singleton")
    .executeTakeFirst();
  if (!instance) return true;
  const { filesFolderId } = instance;
  let marker: string | null = null;
  try {
    marker = await readMarker(filesRoot);
  } catch (error) {
    if (isRefused(error)) return true;
  }
  if (marker && marker === filesFolderId) return true;
  // With no files yet, only a Staaash that never marked a folder takes this one.
  if (
    marker !== "" &&
    !((await holdsKnownFiles(filesRoot)) ?? filesFolderId === null)
  )
    return false;
  // It is the right folder, also when the mark can't be written now. The next
  // look tries again.
  await claimFilesFolder(filesRoot).catch(() => undefined);
  return true;
};
