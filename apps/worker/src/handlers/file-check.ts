import path from "node:path";

import { getDb } from "@staaash/db/client";
import type { BackgroundJobRecord, FileCheckResult } from "@staaash/db/jobs";

import { readAgain, repairFile } from "../backup/damaged-files.js";
import { backupPaths, listBackups, listDrives } from "../backup/drives.js";
import { eachListedFile } from "../backup/run.js";
import {
  getErrorMessage,
  TerminalJobError,
  type JobContext,
} from "../job-context.js";
import { requireFiles } from "../files-folder.js";
import type { WorkerStoragePaths } from "../storage-maintenance.js";

/** Where the newest backup of each drive has this content. */
const findCopies = async (checksum: string) => {
  const copies: string[] = [];
  for (const drive of await listDrives())
    try {
      const [newest] = await listBackups(drive);
      if (!newest) continue;
      let key: string | undefined;
      await eachListedFile(newest, (file) => {
        if (file.checksum === checksum) key = file.key;
      });
      if (key)
        copies.push(
          path.join(backupPaths(newest.folder).library, ...key.split("/")),
        );
    } catch (error) {
      // Another drive may still have it.
      console.warn("[worker] Could not look for a file in a backup.", {
        drive: drive.name,
        error: getErrorMessage(error),
      });
    }
  return copies;
};

const checkFile = async (
  fileId: string,
  disk: { filesRoot: string; signal: AbortSignal },
): Promise<FileCheckResult> => {
  const file = await getDb()
    .selectFrom("File")
    .select(["storageKey", "contentChecksum", "storageDamagedAt"])
    .where("id", "=", fileId)
    .where("storageStatus", "=", "available")
    .executeTakeFirst();
  const checksum = file?.contentChecksum;
  if (!checksum) throw new TerminalJobError("The file can't be checked.");
  const { storageKey, storageDamagedAt } = file;
  const found = await readAgain(disk, {
    storageKey,
    checksum,
    damaged: storageDamagedAt !== null,
  });
  if (found === checksum) return "intact";
  await requireFiles(disk.filesRoot);
  if (found === null) throw new TerminalJobError("The file is gone.");
  // The next try reads it where it is then.
  if (found === undefined) throw new Error("The file changed while read.");
  for (const copy of await findCopies(checksum)) {
    const damaged = { storageKey, checksum, foundChecksum: found };
    if (await repairFile({ ...disk, damaged, copy })) return "repaired";
  }
  return "damaged";
};

/**
 * Someone asked to check a damaged file again. If it still is, the good copy
 * from a backup takes its place, also when a program changed the file: the
 * person was told, and what they had stays as an older version.
 */
export const handleFileCheck = async (
  job: BackgroundJobRecord,
  { filesRoot }: WorkerStoragePaths,
  { signal, updateProgress }: Pick<JobContext, "signal" | "updateProgress">,
) => {
  const { fileId } = job.payloadJson as { fileId: string };
  await updateProgress({
    result: await checkFile(fileId, { filesRoot, signal }),
  });
};
