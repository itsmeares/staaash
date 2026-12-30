import { randomUUID } from "node:crypto";
import { lstat, mkdir, rm } from "node:fs/promises";
import path from "node:path";

import { getDb, sql } from "@staaash/db/client";
import { buildFileVersionStorageKey } from "@staaash/db/file-versions";
import {
  computeFileSha256,
  resolveMutationStoragePath,
} from "@staaash/db/storage-mutation-executor";
import { StorageMutationRejectedError } from "@staaash/db/storage-mutations";
import { buildDerivativeInvalidation } from "@staaash/db/trash-purge";

import {
  runWorkerStorageMutation,
  StorageMutationOwnedError,
} from "../durable-storage-mutation.js";
import { copyWithChecksum } from "./contents.js";
import { isBeingMoved, type StoredItem } from "./snapshot.js";

/** Whether this path no longer belongs to the file the frozen database has. */
export const hasMoved = async ({
  storageKey,
  checksum,
}: Pick<StoredItem, "storageKey" | "checksum">) =>
  (
    await sql<{ moved: boolean }>`
      SELECT NOT EXISTS (
        SELECT 1 FROM "File" WHERE "storageKey" = ${storageKey}
           AND "contentChecksum" IS NOT DISTINCT FROM ${checksum}
        UNION ALL
        SELECT 1 FROM "FileVersion" WHERE "storageKey" = ${storageKey}
           AND "contentChecksum" IS NOT DISTINCT FROM ${checksum}
      ) AS moved
    `.execute(getDb())
  ).rows[0]!.moved;

/** Only while the row still says what was read: new content is not damaged. */
export const markDamaged = async (
  storageKey: string,
  checksum: string,
  damaged: boolean,
) => {
  const now = new Date();
  await getDb()
    .updateTable("File")
    .set({ storageCheckedAt: now, storageDamagedAt: damaged ? now : null })
    .where("storageKey", "=", storageKey)
    .where("contentChecksum", "=", checksum)
    .execute();
};

type FilesOnDisk = { filesRoot: string; signal: AbortSignal };

/** The checksum of what is there now, or null when nothing is. */
const checksumNow = async (
  { filesRoot, signal }: FilesOnDisk,
  storageKey: string,
) => {
  try {
    return await computeFileSha256(
      resolveMutationStoragePath(filesRoot, storageKey),
      signal,
    );
  } catch (error) {
    signal.throwIfAborted();
    const { code } = error as NodeJS.ErrnoException;
    if (code === "ENOENT") return null;
    // The disk can't read it any more.
    if (code === "EIO") return "";
    throw error;
  }
};

/**
 * Reads a file again and corrects its mark. Returns what `checksumNow` found,
 * or undefined when the file moved or got new content in the meantime.
 */
export const readAgain = async (
  disk: FilesOnDisk,
  file: { storageKey: string; checksum: string; damaged: boolean },
) => {
  const { storageKey, checksum, damaged } = file;
  const found = await checksumNow(disk, storageKey);
  if (found === checksum) {
    if (damaged) await markDamaged(storageKey, checksum, false);
    return found;
  }
  // In this order, a change that ends in between shows up in the second answer.
  if ((await isBeingMoved(storageKey, [])) || (await hasMoved(file)))
    return undefined;
  if (found !== null) await markDamaged(storageKey, checksum, true);
  return found;
};

export type DamagedFile = {
  storageKey: string;
  checksum: string;
  /** What is there now, or empty when the disk can't read it. */
  foundChecksum: string;
};

/**
 * Puts the good bytes from a backup at a damaged file's path. What was there
 * stays as an older version. False when the copy in the backup is not good
 * either, or the file changed in the meantime.
 */
export const repairFile = async ({
  filesRoot,
  damaged: { storageKey, checksum, foundChecksum },
  copy,
  signal,
}: FilesOnDisk & { damaged: DamagedFile; copy: string }) => {
  const file = await getDb()
    .selectFrom("File")
    .innerJoin("User", "User.id", "File.ownerUserId")
    .select([
      "File.id",
      "File.originalName",
      "File.mimeType",
      "File.ownerUserId",
      "File.clientModifiedAt",
      "File.modifiedAt",
      "File.storageRevision",
      "User.storageId",
    ])
    .where("File.storageKey", "=", storageKey)
    .where("File.contentChecksum", "=", checksum)
    .where("File.storageStatus", "=", "available")
    .executeTakeFirst();
  if (!file) return false;

  const mutationId = randomUUID();
  const incomingKey = path.posix.join(
    "tmp/incoming",
    mutationId,
    path.posix.basename(storageKey),
  );
  const incoming = resolveMutationStoragePath(filesRoot, incomingKey);
  const leave = () =>
    rm(path.dirname(incoming), { recursive: true, force: true });
  await mkdir(path.dirname(incoming), { recursive: true });
  try {
    const good = await copyWithChecksum(copy, incoming, signal, 0o666).catch(
      (error: unknown) => {
        signal.throwIfAborted();
        // The backup was deleted, or its drive can't read this copy.
        const { code, path: at } = error as NodeJS.ErrnoException;
        if (code === "ENOENT" || code === "EIO" || at === copy) return null;
        throw error;
      },
    );
    if (good?.checksum !== checksum) {
      await leave();
      return false;
    }
    // Another program may have saved the file while the copy was made.
    if (
      (await checksumNow({ filesRoot, signal }, storageKey)) !== foundChecksum
    ) {
      await leave();
      return false;
    }
    const bytes = await lstat(
      resolveMutationStoragePath(filesRoot, storageKey),
    );
    const versionId = randomUUID();
    const versionKey = buildFileVersionStorageKey({
      storageId: file.storageId,
      versionId,
      name: file.originalName,
    });
    const previews = await buildDerivativeInvalidation(filesRoot, file.id);
    const damagedChecksum = foundChecksum || checksum;
    await runWorkerStorageMutation({
      mutationId,
      kind: "upload_replace",
      ownerUserId: file.ownerUserId,
      storagePaths: { filesRoot },
      signal,
      metadataOperations: [
        {
          action: "create_file_version",
          data: {
            id: versionId,
            fileId: file.id,
            ownerUserId: file.ownerUserId,
            storageKey: versionKey,
            mimeType: file.mimeType,
            sizeBytes: String(bytes.size),
            contentChecksum: damagedChecksum,
            clientModifiedAt: file.clientModifiedAt?.toISOString() ?? null,
            savedAt: file.modifiedAt.toISOString(),
          },
        },
        {
          action: "update",
          entityType: "file",
          entityId: file.id,
          preRevision: file.storageRevision,
          // The content is the recorded one again, so its dates stay.
          data: {
            storageCheckedAt: new Date().toISOString(),
            storageDamagedAt: null,
          },
        },
        ...previews.operations,
      ],
      steps: [
        {
          action: "rename",
          sourceKey: storageKey,
          targetKey: versionKey,
          expectedNodeType: "file",
          expectedSizeBytes: BigInt(bytes.size),
          expectedChecksum: damagedChecksum,
        },
        {
          action: "rename",
          sourceKey: incomingKey,
          targetKey: storageKey,
          expectedNodeType: "file",
          expectedSizeBytes: BigInt(good.sizeBytes),
          expectedChecksum: checksum,
        },
        ...previews.steps,
      ],
      entities: [
        {
          entityType: "file",
          entityId: file.id,
          preRevision: file.storageRevision,
          postRevision: file.storageRevision + 1,
          beforeJson: { storageKey, contentChecksum: damagedChecksum },
          afterJson: { storageKey, contentChecksum: checksum },
        },
        ...previews.entities,
      ],
    });
    return true;
  } catch (error) {
    // From here on the journal finishes it, and needs the copy for that.
    if (!(error instanceof StorageMutationOwnedError)) await leave();
    if (error instanceof StorageMutationRejectedError) return false;
    throw error;
  }
};
