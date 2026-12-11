import path from "node:path";

import {
  findNameProblem,
  maxFilesystemComponentBytes,
  takeUtf8Bytes,
} from "@staaash/config/file-names";
import {
  getActiveCommittedStorageKey,
  getActiveFolderStorageKey,
  getStoragePath,
  getTrashedCommittedStorageKey,
  getTrashedFolderStorageKey,
} from "@/server/storage";

import { FilesError } from "./errors";
import type { FolderSummary, StoredFile } from "./types";

// Every disk can hold Windows names. Startup lifts this once it finds a disk
// that keeps names such as `a:b` or `aux.js` exactly as written.
let windowsNamesOnly = true;

export const keepWindowsUnsafeNames = (kept: boolean) => {
  windowsNamesOnly = !kept;
};

/** Whether new names must also fit on a Windows disk. */
export const onlyWindowsNames = () => windowsNamesOnly;

// Linux PATH_MAX is 4096 bytes including the terminating NUL.
const maxFilesystemPathBytes = 4095;

const truncateStorageComponentName = ({
  name,
  maxBytes,
  preserveExtension,
}: {
  name: string;
  maxBytes: number;
  preserveExtension: boolean;
}) => {
  if (Buffer.byteLength(name) <= maxBytes) return name;
  const extension = preserveExtension ? path.posix.extname(name) : "";
  const extensionBytes = Buffer.byteLength(extension);
  if (extension && extensionBytes < maxBytes) {
    return `${takeUtf8Bytes(name.slice(0, -extension.length), maxBytes - extensionBytes)}${extension}`;
  }
  return takeUtf8Bytes(name, maxBytes);
};

const segmentErrorCodes = {
  file: {
    required: "FILE_NAME_REQUIRED",
    invalidCharacter: "FILE_NAME_INVALID_CHARACTER",
    tooLong: "FILE_NAME_TOO_LONG",
    trailingSpaceOrDot: "FILE_NAME_TRAILING_SPACE_OR_DOT",
    reserved: "FILE_NAME_RESERVED",
  },
  folder: {
    required: "FOLDER_NAME_REQUIRED",
    invalidCharacter: "FOLDER_NAME_INVALID_CHARACTER",
    tooLong: "FOLDER_NAME_TOO_LONG",
    trailingSpaceOrDot: "FOLDER_NAME_TRAILING_SPACE_OR_DOT",
    reserved: "FOLDER_NAME_RESERVED",
  },
} as const;

// A trailing space is trimmed below, but a Windows disk refuses it as typed.
const findSegmentError = (rawValue: string, value: string) =>
  findNameProblem(value, windowsNamesOnly) ??
  (windowsNamesOnly && rawValue.endsWith(" ") ? "trailingSpaceOrDot" : null);

const validateSegment = (rawValue: string, kind: "file" | "folder") => {
  if (typeof rawValue !== "string") {
    throw new FilesError(segmentErrorCodes[kind].required);
  }
  const value = rawValue.trim();
  const error = findSegmentError(rawValue, value);
  if (error) throw new FilesError(segmentErrorCodes[kind][error]);
  return value;
};

export const assertStorageKeysFit = (storageKeys: Iterable<string>) => {
  for (const storageKey of storageKeys) {
    if (
      Buffer.byteLength(getStoragePath(storageKey)) > maxFilesystemPathBytes
    ) {
      throw new FilesError("STORAGE_PATH_TOO_LONG");
    }
  }
};

export const normalizeFolderName = (value: string) =>
  validateSegment(value, "folder");

export const normalizeFileName = (value: string) =>
  validateSegment(value, "file");

export const buildIsolatedTrashStorageKey = ({
  ownerStorageId,
  kind,
  name,
  deletedAt,
  trashEntryId,
}: {
  ownerStorageId: string;
  kind: "file" | "folder";
  name: string;
  deletedAt: Date;
  trashEntryId: string;
}) => {
  const timestamp = deletedAt
    .toISOString()
    .replace("T", " ")
    .replaceAll(":", "-")
    .replace("Z", " UTC");
  const collisionSuffix = ` (${BigInt(`0x${trashEntryId.replaceAll("-", "")}`)})`;
  const prefix = `${timestamp} - `;
  const safeName = truncateStorageComponentName({
    name,
    maxBytes:
      maxFilesystemComponentBytes -
      Buffer.byteLength(prefix) -
      Buffer.byteLength(collisionSuffix),
    preserveExtension: kind === "file",
  });
  return path.posix.join(
    ".trash",
    ownerStorageId,
    kind === "file" ? "files" : "folders",
    `${prefix}${safeName}${collisionSuffix}`,
  );
};

const buildFolderPathSegments = ({
  folder,
  folderMap,
  filesRoot,
}: {
  folder: FolderSummary;
  folderMap: Map<string, FolderSummary>;
  filesRoot: FolderSummary;
}) => {
  if (folder.id === filesRoot.id) {
    return [];
  }

  const segments: string[] = [];
  const visited = new Set<string>();
  let current: FolderSummary | undefined = folder;

  while (current && !visited.has(current.id) && current.id !== filesRoot.id) {
    visited.add(current.id);
    segments.unshift(current.name);
    current = current.parentId ? folderMap.get(current.parentId) : undefined;
  }

  return segments;
};

export const buildFolderStorageKey = ({
  folder,
  folderMap,
  filesRoot,
  trashed,
}: {
  folder: FolderSummary;
  folderMap: Map<string, FolderSummary>;
  filesRoot: FolderSummary;
  trashed: boolean;
}) => {
  const folderPathSegments = buildFolderPathSegments({
    folder,
    folderMap,
    filesRoot,
  });

  return trashed
    ? getTrashedFolderStorageKey({
        storageId: folder.ownerStorageId,
        folderPathSegments,
      })
    : getActiveFolderStorageKey({
        storageId: folder.ownerStorageId,
        folderPathSegments,
      });
};

export const buildFileStorageKey = ({
  file,
  folderMap,
  filesRoot,
  trashed,
}: {
  file: Pick<StoredFile, "ownerStorageId" | "folderId" | "name">;
  folderMap: Map<string, FolderSummary>;
  filesRoot: FolderSummary;
  trashed: boolean;
}) => {
  const parentFolder = file.folderId
    ? (folderMap.get(file.folderId) ?? filesRoot)
    : filesRoot;
  const folderPathSegments = buildFolderPathSegments({
    folder: parentFolder,
    folderMap,
    filesRoot,
  });

  return trashed
    ? getTrashedCommittedStorageKey({
        storageId: file.ownerStorageId,
        folderPathSegments,
        fileName: file.name,
      })
    : getActiveCommittedStorageKey({
        storageId: file.ownerStorageId,
        folderPathSegments,
        fileName: file.name,
      });
};
