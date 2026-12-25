import { lstat } from "node:fs/promises";
import path from "node:path";

import { getDb } from "./client";
import {
  calculateStorageFileChecksum,
  resolveMutationStoragePath,
  StorageMutationAmbiguityError,
} from "./storage-mutation-executor";
import type {
  StorageMetadataOperation,
  StorageMutationEntityInput,
  StorageMutationStepInput,
} from "./storage-mutations";

export const DEFAULT_FILE_VERSION_RETENTION_DAYS = 30;
/** The daily cleanup also drops the oldest versions past this many per file. */
export const MAX_FILE_VERSIONS_PER_FILE = 100;

const SAFE_EXTENSION = /^\.[A-Za-z0-9]{1,16}$/;

/**
 * Older versions live apart from originals and trash, one flat folder per
 * account. The id keeps every path unique for good, and the extension lets
 * the bytes open on their own.
 */
export const buildFileVersionStorageKey = ({
  storageId,
  versionId,
  name,
}: {
  storageId: string;
  versionId: string;
  name: string;
}) => {
  const extension = path.posix.extname(name);
  return path.posix.join(
    "versions",
    storageId,
    `${versionId}${SAFE_EXTENSION.test(extension) ? extension : ""}`,
  );
};

export type StoredFileVersion = {
  id: string;
  fileId: string;
  storageKey: string;
  sizeBytes: bigint;
  contentChecksum: string;
  storageRevision: number;
};

export const findFileVersions = async (
  fileIds: string[],
): Promise<StoredFileVersion[]> =>
  fileIds.length === 0
    ? []
    : getDb()
        .selectFrom("FileVersion")
        .select([
          "id",
          "fileId",
          "storageKey",
          "sizeBytes",
          "contentChecksum",
          "storageRevision",
        ])
        .where("fileId", "in", fileIds)
        .orderBy("createdAt")
        .execute();

/**
 * A damaged version is deleted as the person found it: the step then expects
 * the bytes on disk now, and still stops if they change before it runs.
 */
const asFoundOnDisk = async (
  filesRoot: string,
  version: StoredFileVersion,
): Promise<StoredFileVersion> => {
  const stats = await lstat(
    resolveMutationStoragePath(filesRoot, version.storageKey),
  ).catch(() => null);
  if (!stats?.isFile()) return version;
  try {
    return {
      ...version,
      sizeBytes: BigInt(stats.size),
      contentChecksum: await calculateStorageFileChecksum(
        filesRoot,
        version.storageKey,
      ),
    };
  } catch (error) {
    if (error instanceof StorageMutationAmbiguityError) return version;
    throw error;
  }
};

/**
 * Removes versions the way derivatives go: the rows in the metadata commit,
 * the bytes in cleanup after it. Their operations must run before the file's
 * own delete, since the foreign key refuses to orphan them.
 */
export const buildFileVersionPurge = async (
  filesRoot: string,
  stored: StoredFileVersion[],
) => {
  const versions: StoredFileVersion[] = [];
  for (const version of stored)
    versions.push(await asFoundOnDisk(filesRoot, version));
  return {
    operations: versions.map((version): StorageMetadataOperation => ({
      action: "delete",
      entityType: "version",
      entityId: version.id,
      preRevision: version.storageRevision,
    })),
    steps: versions.map((version): StorageMutationStepInput => ({
      action: "delete_file",
      targetKey: version.storageKey,
      expectedNodeType: "file",
      expectedSizeBytes: version.sizeBytes,
      expectedChecksum: version.contentChecksum,
    })),
    entities: versions.map((version): StorageMutationEntityInput => ({
      entityType: "version",
      entityId: version.id,
      preRevision: version.storageRevision,
      postRevision: version.storageRevision + 1,
      beforeJson: { storageKey: version.storageKey },
      afterJson: null,
    })),
  };
};
