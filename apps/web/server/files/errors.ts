import { STORAGE_FULL_MESSAGE } from "@staaash/config";

type FilesErrorCode =
  | "ACCESS_DENIED"
  | "FILE_ALREADY_ACTIVE"
  | "FILE_CONTENT_CHANGED"
  | "FILE_CONTENT_MISSING"
  | "FILE_DELETE_REQUIRES_TRASH"
  | "FILE_MOVE_NOOP"
  | "FILE_NAME_CONFLICT"
  | "FILE_NAME_INVALID"
  | "FILE_NAME_INVALID_CHARACTER"
  | "FILE_NAME_REQUIRED"
  | "FILE_NAME_RESERVED"
  | "FILE_NAME_TOO_LONG"
  | "FILE_NAME_TRAILING_SPACE_OR_DOT"
  | "FILE_NOT_FOUND"
  | "FILE_VERSION_NOT_FOUND"
  | "FILE_VERSION_DAMAGED"
  | "FILE_VERSION_FILE_IN_TRASH"
  | "FOLDER_ALREADY_ACTIVE"
  | "FOLDER_COPY_CYCLE"
  | "FOLDER_MOVE_CYCLE"
  | "FOLDER_MOVE_NOOP"
  | "FOLDER_NAME_CONFLICT"
  | "FOLDER_NAME_INVALID"
  | "FOLDER_NAME_INVALID_CHARACTER"
  | "FOLDER_NAME_REQUIRED"
  | "FOLDER_NAME_RESERVED"
  | "FOLDER_NAME_TOO_LONG"
  | "FOLDER_NAME_TRAILING_SPACE_OR_DOT"
  | "FOLDER_NOT_FOUND"
  | "FOLDER_ROOT_IMMUTABLE"
  | "LOCKED"
  | "LOCKED_ROOT_IMMUTABLE"
  | "LOCKED_NOT_ALLOWED"
  | "LOCKED_COPY_OUT"
  | "LOCKED_NAME_TAKEN"
  | "STORAGE_PATH_TOO_LONG"
  | "USER_STORAGE_QUOTA_EXCEEDED";

const filesErrorMessages: Record<FilesErrorCode, string> = {
  ACCESS_DENIED: "You do not have access to that folder.",
  FILE_ALREADY_ACTIVE: "That file is already active.",
  FILE_CONTENT_CHANGED:
    "This file's data on disk doesn't match its record, so it can't be downloaded right now.",
  FILE_CONTENT_MISSING:
    "This file's data is missing from storage, so it cannot be restored.",
  FILE_DELETE_REQUIRES_TRASH:
    "Files must be moved to trash before they can be permanently deleted.",
  FILE_MOVE_NOOP: "That file is already in that location.",
  FILE_NAME_CONFLICT:
    "An active file or folder already uses that name in this location.",
  FILE_NAME_INVALID: "File names cannot contain forward or back slashes.",
  FILE_NAME_INVALID_CHARACTER:
    "File names cannot contain Windows-reserved path characters or NUL.",
  FILE_NAME_REQUIRED: "File name is required.",
  FILE_NAME_RESERVED: "That file name is reserved and cannot be used.",
  FILE_NAME_TOO_LONG: "File names can be at most 255 bytes long.",
  FILE_NAME_TRAILING_SPACE_OR_DOT:
    "File names cannot end with a space or a dot.",
  FILE_NOT_FOUND: "That file does not exist.",
  FILE_VERSION_NOT_FOUND: "That older version is no longer kept.",
  FILE_VERSION_DAMAGED:
    "That older version's content is missing or changed on disk, so it can't be restored or downloaded.",
  FILE_VERSION_FILE_IN_TRASH:
    "This file is in the trash. Restore it from Trash first.",
  FOLDER_ALREADY_ACTIVE: "That folder is already active.",
  FOLDER_COPY_CYCLE:
    "A folder cannot be copied into itself or one of its descendants.",
  FOLDER_MOVE_CYCLE:
    "A folder cannot be moved into itself or one of its descendants.",
  FOLDER_MOVE_NOOP: "That folder is already in that location.",
  FOLDER_NAME_CONFLICT:
    "An active file or folder already uses that name in this location.",
  FOLDER_NAME_INVALID: "Folder names cannot contain forward or back slashes.",
  FOLDER_NAME_INVALID_CHARACTER:
    "Folder names cannot contain Windows-reserved path characters or NUL.",
  FOLDER_NAME_REQUIRED: "Folder name is required.",
  FOLDER_NAME_RESERVED: "That folder name is reserved and cannot be used.",
  FOLDER_NAME_TOO_LONG: "Folder names can be at most 255 bytes long.",
  FOLDER_NAME_TRAILING_SPACE_OR_DOT:
    "Folder names cannot end with a space or a dot.",
  FOLDER_NOT_FOUND: "That folder does not exist.",
  FOLDER_ROOT_IMMUTABLE:
    "The files root cannot be renamed, moved, trashed, or restored.",
  LOCKED: "Locked is closed. Enter your PIN to open it.",
  LOCKED_ROOT_IMMUTABLE:
    "Locked itself cannot be renamed, moved, trashed, or shared.",
  LOCKED_NOT_ALLOWED:
    "Items in Locked can't be shared, favorited, or pinned. Move them out first.",
  LOCKED_COPY_OUT: "Copies stay in Locked. Use Move out.",
  LOCKED_NAME_TAKEN:
    "Your Files has a folder named .staaash-locked. Rename it, then set up Locked.",
  STORAGE_PATH_TOO_LONG:
    "That location is nested too deeply for the storage filesystem.",
  USER_STORAGE_QUOTA_EXCEEDED: STORAGE_FULL_MESSAGE,
};

const filesErrorStatuses: Record<FilesErrorCode, number> = {
  ACCESS_DENIED: 403,
  FILE_ALREADY_ACTIVE: 409,
  FILE_CONTENT_CHANGED: 409,
  FILE_CONTENT_MISSING: 409,
  FILE_DELETE_REQUIRES_TRASH: 409,
  FILE_MOVE_NOOP: 409,
  FILE_NAME_CONFLICT: 409,
  FILE_NAME_INVALID: 400,
  FILE_NAME_INVALID_CHARACTER: 400,
  FILE_NAME_REQUIRED: 400,
  FILE_NAME_RESERVED: 400,
  FILE_NAME_TOO_LONG: 400,
  FILE_NAME_TRAILING_SPACE_OR_DOT: 400,
  FILE_NOT_FOUND: 404,
  FILE_VERSION_NOT_FOUND: 404,
  FILE_VERSION_DAMAGED: 409,
  FILE_VERSION_FILE_IN_TRASH: 409,
  FOLDER_ALREADY_ACTIVE: 409,
  FOLDER_COPY_CYCLE: 409,
  FOLDER_MOVE_CYCLE: 409,
  FOLDER_MOVE_NOOP: 409,
  FOLDER_NAME_CONFLICT: 409,
  FOLDER_NAME_INVALID: 400,
  FOLDER_NAME_REQUIRED: 400,
  FOLDER_NAME_INVALID_CHARACTER: 400,
  FOLDER_NAME_RESERVED: 400,
  FOLDER_NAME_TOO_LONG: 400,
  FOLDER_NAME_TRAILING_SPACE_OR_DOT: 400,
  FOLDER_NOT_FOUND: 404,
  FOLDER_ROOT_IMMUTABLE: 409,
  LOCKED: 403,
  LOCKED_ROOT_IMMUTABLE: 409,
  LOCKED_NOT_ALLOWED: 409,
  LOCKED_COPY_OUT: 409,
  LOCKED_NAME_TAKEN: 409,
  STORAGE_PATH_TOO_LONG: 400,
  USER_STORAGE_QUOTA_EXCEEDED: 413,
};

export class FilesError extends Error {
  readonly code: FilesErrorCode;
  readonly status: number;

  constructor(
    code: FilesErrorCode,
    message = filesErrorMessages[code],
    /** Sent to the client with the error, such as the item in the way. */
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "FilesError";
    this.code = code;
    this.status = filesErrorStatuses[code];
  }
}

type ResumableCompletionErrorCode =
  | "RESUMABLE_COMMIT_RETRYABLE"
  | "RESUMABLE_COMMIT_AMBIGUOUS";

const resumableCompletionErrorDetails: Record<
  ResumableCompletionErrorCode,
  { status: number; message: string }
> = {
  RESUMABLE_COMMIT_RETRYABLE: {
    status: 503,
    message: "Upload completion was rolled back safely. Retry completion.",
  },
  RESUMABLE_COMMIT_AMBIGUOUS: {
    status: 500,
    message: "Upload completion requires storage reconciliation.",
  },
};

export class ResumableCompletionError extends Error {
  readonly code: ResumableCompletionErrorCode;
  readonly status: number;

  constructor(code: ResumableCompletionErrorCode, options?: ErrorOptions) {
    super(resumableCompletionErrorDetails[code].message, options);
    this.name = "ResumableCompletionError";
    this.code = code;
    this.status = resumableCompletionErrorDetails[code].status;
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
