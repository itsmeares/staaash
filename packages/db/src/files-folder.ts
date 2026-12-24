import { randomUUID } from "node:crypto";
import { lstat, readFile, rename, writeFile } from "node:fs/promises";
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
      const draft = `${markerPath(filesRoot)}.new`;
      await writeFile(draft, `${id}\n`);
      await syncFile(draft);
      await rename(draft, markerPath(filesRoot));
      await syncDirectory(filesRoot);
      await tx
        .updateTable("Instance")
        .set({ filesFolderId: id })
        .where("id", "=", "singleton")
        .execute();
    });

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
  const found = await Promise.all(
    files.map(({ storageKey }) =>
      lstat(resolveMutationStoragePath(filesRoot, storageKey)).then(
        () => true,
        isRefused,
      ),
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
