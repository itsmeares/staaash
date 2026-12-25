import path from "node:path";
import { mkdir } from "node:fs/promises";

import { env } from "@/lib/env";

const STORAGE_DIRECTORIES = {
  files: "files",
  trash: ".trash",
  tmp: "tmp",
  derivatives: "derivatives",
  derivativesTmp: "tmp/derivatives",
} as const;

const resolveWithinRoot = (...segments: string[]) => {
  const root = path.resolve(env.UPLOAD_LOCATION);
  const resolved = path.resolve(root, ...segments);

  if (resolved !== root && !resolved.startsWith(`${root}${path.sep}`)) {
    throw new Error("Resolved path escaped the configured file root.");
  }

  return resolved;
};

export const getStorageRoot = () => path.resolve(env.UPLOAD_LOCATION);

export const getStoragePath = (storageKey: string) =>
  resolveWithinRoot(storageKey);

export const getUserFilesRootStorageKey = (storageId: string) =>
  path.posix.join(STORAGE_DIRECTORIES.files, storageId);

export const getUserTrashRootStorageKey = (storageId: string) =>
  path.posix.join(STORAGE_DIRECTORIES.trash, storageId);

export const getActiveCommittedStorageKey = ({
  storageId,
  folderPathSegments,
  fileName,
}: {
  storageId: string;
  folderPathSegments: string[];
  fileName: string;
}) =>
  path.posix.join(
    getUserFilesRootStorageKey(storageId),
    ...folderPathSegments,
    fileName,
  );

export const getActiveFolderStorageKey = ({
  storageId,
  folderPathSegments,
}: {
  storageId: string;
  folderPathSegments: string[];
}) =>
  path.posix.join(getUserFilesRootStorageKey(storageId), ...folderPathSegments);

export const getTmpUploadPath = (uploadId: string) =>
  resolveWithinRoot(STORAGE_DIRECTORIES.tmp, `${uploadId}.upload`);

export const getWorkerHeartbeatPath = () =>
  resolveWithinRoot(STORAGE_DIRECTORIES.tmp, "worker-heartbeat.json");

export const ensureStorageDirectories = async () => {
  await Promise.all(
    Object.values(STORAGE_DIRECTORIES).map((directory) =>
      mkdir(resolveWithinRoot(directory), { recursive: true }),
    ),
  );
};
