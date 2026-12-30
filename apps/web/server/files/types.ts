import type { ViewerKind } from "@staaash/config/media-types";
import type { StorageMutationState } from "@/server/storage-read-guard";
import type { FolderPreviewFile } from "@/server/files/folder-previews";

export type FilesActor = {
  actorUserId: string;
  /** Locked is open in this browser. Missing means closed. */
  lockedOpen?: boolean;
};

export type FolderSummary = {
  id: string;
  ownerUserId: string;
  ownerStorageId: string;
  parentId: string | null;
  name: string;
  isFilesRoot: boolean;
  /** The top folder of Locked. */
  isLockedRoot: boolean;
  /** Inside Locked, the top folder included. */
  locked: boolean;
  /** A named swatch or a custom "#rrggbb"; null is the default. */
  color?: string | null;
  /** A folder icon name; null is the plain folder. */
  icon?: string | null;
  deletedAt: Date | null;
  storageRevision?: number;
  trashEntryId?: string | null;
  storageMutation?: StorageMutationState | null;
  createdAt: Date;
  updatedAt: Date;
  modifiedAt: Date;
};

export type FileSummary = {
  id: string;
  ownerUserId: string;
  ownerStorageId: string;
  folderId: string | null;
  name: string;
  mimeType: string;
  sizeBytes: number;
  viewerKind: ViewerKind | null;
  /** Its content is gone from storage; an upload repairs it. */
  contentMissing?: boolean;
  /** The bytes on the disk are not the ones that were saved. */
  contentDamaged?: boolean;
  /** Inside Locked: its folder is. */
  locked: boolean;
  storageRevision?: number;
  trashEntryId?: string | null;
  storageMutation?: StorageMutationState | null;
  /** The modified time on the uploader's computer, when it sent one. */
  clientModifiedAt?: Date | null;
  deletedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
  /** The Modified date people see. */
  modifiedAt: Date;
};

/** Older content of a file, kept after newer content replaced it. */
export type FileVersionSummary = {
  id: string;
  mimeType: string;
  sizeBytes: number;
  /** What the file list showed as Modified while this was the content. */
  savedAt: Date;
  /** When newer content replaced it. */
  replacedAt: Date;
  /** When it is old enough for the daily cleanup; the 100-per-file cap can remove it sooner. */
  expiresAt: Date;
  /** The content from before the browser editor first saved; cleanup skips it. */
  keptUntilDeleted: boolean;
  /** False when its bytes are missing or a different size on disk. */
  available: boolean;
};

export type StoredFile = FileSummary & {
  storageKey: string;
  storageStatus: "available" | "missing";
  storageCheckedAt: Date | null;
  storageMissingAt: Date | null;
  storageDamagedAt: Date | null;
  contentChecksum: string | null;
  storageMutation?: StorageMutationState | null;
};

export type FilesBreadcrumb = {
  id: string;
  name: string;
  href: string;
};

/** A folder in the move picker's tree. */
export type MoveTarget = {
  id: string;
  parentId: string | null;
  name: string;
  pathLabel: string;
  isFilesRoot: boolean;
  color: string | null;
};

export type BatchMoveItem = {
  id: string;
  kind: "file" | "folder";
};

export type BatchMoveResult =
  | (BatchMoveItem & {
      status: "moved";
    })
  | (BatchMoveItem & {
      status: "failed";
      code: string;
      error: string;
      retryable?: boolean;
    });

export type BatchMoveResponse = {
  movedCount: number;
  failedCount: number;
  results: BatchMoveResult[];
};

export type BatchMoveOperationStatus =
  | "queued"
  | "running"
  | "succeeded"
  | "recovery_required";

export type BatchMoveOperationResponse = {
  operationId: string;
  status: BatchMoveOperationStatus;
  response?: BatchMoveResponse;
  error?: string;
  items?: BatchMoveItem[];
  destinationFolderId?: string;
  source?: "direct" | "paste";
};

export type FilesListing = {
  total: number;
  counts: { folders: number; files: number };
  ownerUserId: string;
  currentFolder: FolderSummary;
  breadcrumbs: FilesBreadcrumb[];
  childFolders: FolderSummary[];
  files: FileSummary[];
  /** Up to two file ids per child folder whose thumbnails can peek out. */
  folderPreviews: Record<string, FolderPreviewFile[]>;
};

export type FolderRestoreLocation = {
  kind: "original-parent" | "files-root" | "locked-root";
  folderId: string;
  folderName: string;
  pathLabel: string;
};

export type FolderMutationResult = {
  folder: FolderSummary;
  restoredTo?: FolderRestoreLocation;
};

export type FolderOperationError = {
  status: number;
  code: string;
  message: string;
  /** The journal change that holds the folder, when one does. */
  mutationKind?: string;
};

/** A folder change running in the background. */
export type FolderOperationResponse = {
  operationId: string;
  status: "queued" | "running" | "succeeded" | "failed" | "recovery_required";
  /** Files and folders in the tree, the folder itself included. */
  totalCount: number;
  /** Items whose change is committed so far. */
  doneCount: number;
  response?: FolderMutationResult;
  error?: FolderOperationError;
};

export type FileMutationResult = {
  file?: FileSummary;
  deletedFileId?: string;
  restoredTo?: FolderRestoreLocation;
};

export type TrashFolderSummary = {
  folder: FolderSummary;
  originalPathLabel: string;
  restoreLocation: FolderRestoreLocation;
};

export type TrashFileSummary = {
  file: FileSummary;
  originalPathLabel: string;
  restoreLocation: FolderRestoreLocation;
};

export type TrashListing = {
  total: number;
  order?: string[];
  filesRoot: FolderSummary;
  items: TrashFolderSummary[];
  files: TrashFileSummary[];
};

export type TrashClearResult = {
  deletedFolderCount: number;
  deletedFileCount: number;
};

export type ClearTrashOperationResponse = {
  operationId: string;
  status: BatchMoveOperationStatus;
  /** Top-level trash items this run purges. */
  totalCount: number;
  /** Items finished so far, purged or skipped. */
  doneCount: number;
  response?: TrashClearResult;
  error?: string;
};
