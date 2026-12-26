import { STORAGE_FULL_MESSAGE } from "@staaash/config";

const filesErrors = {
  ACCESS_DENIED: [403, "You do not have access to that folder."],
  FILE_ALREADY_ACTIVE: [409, "That file is already active."],
  FILE_CONTENT_CHANGED: [
    409,
    "This file's data on disk doesn't match its record, so it can't be downloaded right now.",
  ],
  FILE_CONTENT_MISSING: [
    409,
    "This file's content is missing from storage. Upload the file again to repair it.",
  ],
  FILE_DELETE_REQUIRES_TRASH: [
    409,
    "Files must be moved to trash before they can be permanently deleted.",
  ],
  FILE_MOVE_NOOP: [409, "That file is already in that location."],
  FILE_NAME_CONFLICT: [
    409,
    "An active file or folder already uses that name in this location.",
  ],
  FILE_NAME_INVALID_CHARACTER: [
    400,
    "File names cannot contain Windows-reserved path characters or NUL.",
  ],
  FILE_NAME_REQUIRED: [400, "File name is required."],
  FILE_NAME_RESERVED: [400, "That file name is reserved and cannot be used."],
  FILE_NAME_TOO_LONG: [400, "File names can be at most 255 bytes long."],
  FILE_NAME_TRAILING_SPACE_OR_DOT: [
    400,
    "File names cannot end with a space or a dot.",
  ],
  FILE_NOT_FOUND: [404, "That file does not exist."],
  FILE_VERSION_NOT_FOUND: [404, "That older version is no longer kept."],
  FILE_VERSION_DAMAGED: [
    409,
    "That older version's content is missing or changed on disk, so it can't be restored or downloaded.",
  ],
  FILE_VERSION_FILE_IN_TRASH: [
    409,
    "This file is in the trash. Restore it from Trash first.",
  ],
  FOLDER_ALREADY_ACTIVE: [409, "That folder is already active."],
  FOLDER_COPY_CYCLE: [
    409,
    "A folder cannot be copied into itself or one of its descendants.",
  ],
  FOLDER_MOVE_CYCLE: [
    409,
    "A folder cannot be moved into itself or one of its descendants.",
  ],
  FOLDER_MOVE_NOOP: [409, "That folder is already in that location."],
  FOLDER_NAME_CONFLICT: [
    409,
    "An active file or folder already uses that name in this location.",
  ],
  FOLDER_NAME_INVALID: [
    400,
    "Folder names cannot contain forward or back slashes.",
  ],
  FOLDER_NAME_INVALID_CHARACTER: [
    400,
    "Folder names cannot contain Windows-reserved path characters or NUL.",
  ],
  FOLDER_NAME_REQUIRED: [400, "Folder name is required."],
  FOLDER_NAME_RESERVED: [
    400,
    "That folder name is reserved and cannot be used.",
  ],
  FOLDER_NAME_TOO_LONG: [400, "Folder names can be at most 255 bytes long."],
  FOLDER_NAME_TRAILING_SPACE_OR_DOT: [
    400,
    "Folder names cannot end with a space or a dot.",
  ],
  FOLDER_NOT_FOUND: [404, "That folder does not exist."],
  FOLDER_TRASH_TOO_OLD: [
    409,
    "This folder went into the trash before Staaash 1.0, so it can't be restored. Its files are still kept.",
  ],
  FOLDER_ROOT_IMMUTABLE: [
    409,
    "The files root cannot be renamed, moved, trashed, or restored.",
  ],
  LOCKED: [403, "Locked is closed. Enter your PIN to open it."],
  LOCKED_ROOT_IMMUTABLE: [
    409,
    "Locked itself cannot be renamed, moved, trashed, or shared.",
  ],
  LOCKED_NOT_ALLOWED: [
    409,
    "Items in Locked can't be shared, favorited, or pinned. Move them out first.",
  ],
  LOCKED_COPY_OUT: [409, "Copies stay in Locked. Use Move out."],
  LOCKED_NAME_TAKEN: [
    409,
    "Your Files has a folder named .staaash-locked. Rename it, then set up Locked.",
  ],
  STORAGE_PATH_TOO_LONG: [
    400,
    "That location is nested too deeply for the storage filesystem.",
  ],
  USER_STORAGE_QUOTA_EXCEEDED: [413, STORAGE_FULL_MESSAGE],
} satisfies Record<string, [status: number, message: string]>;
export type FilesErrorCode = keyof typeof filesErrors;

export class FilesError extends Error {
  readonly code: FilesErrorCode;
  readonly status: number;

  constructor(
    code: FilesErrorCode,
    message = filesErrors[code][1],
    /** Sent to the client with the error, such as the item in the way. */
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "FilesError";
    this.code = code;
    this.status = filesErrors[code][0];
  }
}

type RevisionedItem = {
  id: string;
  name: string;
  storageRevision?: number;
} & (
  | {
      folderId: string | null;
      sizeBytes: number;
      contentChecksum?: string | null;
    }
  | { parentId: string | null }
);

/** What a sync client needs to decide about an item that is in its way. */
export const conflictDetails = (item: RevisionedItem) => ({
  type: "folderId" in item ? ("file" as const) : ("folder" as const),
  id: item.id,
  storageRevision: item.storageRevision ?? 0,
  contentChecksum: "folderId" in item ? (item.contentChecksum ?? null) : null,
  size: "folderId" in item ? item.sizeBytes : null,
  parentId: "folderId" in item ? item.folderId : item.parentId,
  name: item.name,
});

/** The item changed since the client last saw it; the details are its current state. */
export class RevisionConflictError extends Error {
  readonly status = 409;
  readonly code = "REVISION_MISMATCH";

  constructor(readonly details: ReturnType<typeof conflictDetails>) {
    super("This item changed since you last saw it.");
  }
}

/**
 * A sync client's edit applies only to the revision it last saw, and, when it
 * names one, only to that item: another item can take the name at the same
 * revision.
 */
export const assertRevision = (
  item: RevisionedItem,
  ifRevision: number | undefined,
  ifId?: string,
) => {
  if (
    (ifRevision === undefined || (item.storageRevision ?? 0) === ifRevision) &&
    (ifId === undefined || item.id === ifId)
  ) {
    return;
  }
  throw new RevisionConflictError(conflictDetails(item));
};
