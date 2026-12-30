import type {
  ShareAccess,
  ShareSenderName,
  ShareTargetType,
} from "@staaash/db/client";

import type { FileSummary, FolderSummary } from "@/server/files/types";

// A new or renewed link ends after this unless its owner picks another date.
export const SHARE_DEFAULT_LIFETIME_MS = 30 * 24 * 60 * 60 * 1000;

export type ShareLinkStatus =
  | "active"
  | "expired"
  | "revoked"
  | "target-unavailable";

export type StoredShareLink = {
  id: string;
  createdByUserId: string;
  targetType: ShareTargetType;
  fileId: string | null;
  folderId: string | null;
  tokenLookupKey: string;
  tokenHash: string;
  passwordHash: string | null;
  downloadDisabled: boolean;
  access: ShareAccess;
  /** The owner's own name for the link. */
  label: string | null;
  uploadTitle: string | null;
  uploadNote: string | null;
  senderName: ShareSenderName;
  uploadLimitBytes: bigint | null;
  receivedFiles: number;
  receivedBytes: bigint;
  lastReceivedAt: Date | null;
  expiresAt: Date;
  revokedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
};

/** What the owner sets on a link that takes files, and its name. */
export type UploadLinkSettings = {
  label?: string | null;
  uploadTitle?: string | null;
  uploadNote?: string | null;
  senderName?: ShareSenderName;
  uploadLimitBytes?: number | null;
};

export type ShareTargetSummary =
  | {
      targetType: "file";
      id: string;
      ownerUserId: string;
      ownerStorageId: string;
      name: string;
      folderId: string | null;
      mimeType: string;
      sizeBytes: number;
      storageRevision?: number;
      pathLabel: string;
      deletedAt: Date | null;
    }
  | {
      targetType: "folder";
      id: string;
      ownerUserId: string;
      ownerStorageId: string;
      name: string;
      parentId: string | null;
      isFilesRoot: boolean;
      pathLabel: string;
      deletedAt: Date | null;
    };

export type ShareLinkSummary = {
  id: string;
  createdByUserId: string;
  targetType: ShareTargetType;
  fileId: string | null;
  folderId: string | null;
  shareUrl: string;
  hasPassword: boolean;
  downloadDisabled: boolean;
  access: ShareAccess;
  /** The owner's own name for the link. */
  label: string | null;
  uploadTitle: string | null;
  uploadNote: string | null;
  senderName: ShareSenderName;
  uploadLimitBytes: number | null;
  receivedFiles: number;
  receivedBytes: number;
  lastReceivedAt: Date | null;
  expiresAt: Date;
  revokedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
  status: ShareLinkStatus;
  target: ShareTargetSummary;
};

type ShareAccessState = {
  requiresPassword: boolean;
  isUnlocked: boolean;
};

type SharedFolderListing = {
  rootFolder: FolderSummary;
  currentFolder: FolderSummary;
  breadcrumbs: Array<{
    id: string;
    name: string;
    href: string;
  }>;
  childFolders: FolderSummary[];
  files: FileSummary[];
};

/** An upload link's page: what to send, never what is already there. */
export type PublicUploadLink = {
  kind: "upload";
  share: ShareLinkSummary;
  access: ShareAccessState;
  folder: FolderSummary;
};

export type PublicShareResolution =
  | PublicUploadLink
  | {
      kind: "file";
      share: ShareLinkSummary;
      access: ShareAccessState;
      file: FileSummary;
    }
  | {
      kind: "folder";
      share: ShareLinkSummary;
      access: ShareAccessState;
      listing: SharedFolderListing;
    };

export type PublicShareContext =
  | PublicUploadLink
  | Extract<PublicShareResolution, { kind: "file" }>
  | {
      kind: "folder";
      share: ShareLinkSummary;
      access: ShareAccessState;
      listing: Pick<SharedFolderListing, "rootFolder" | "currentFolder">;
    };

export type PublicShareFilePreview = {
  safeInlineMimeType: string | null;
  /** A photo whose JPEG is still being made, so a reload will show it. */
  previewComing?: boolean;
};

/** Every link of each item in a folder, oldest first. */
export type ShareFilesLookup = {
  currentFolderShares: ShareLinkSummary[];
  sharesByFolderId: Record<string, ShareLinkSummary[]>;
  sharesByFileId: Record<string, ShareLinkSummary[]>;
};

export type ShareDownloadResult = {
  file: FileSummary & {
    storageKey: string;
    contentChecksum: string | null;
    storageDamagedAt: Date | null;
  };
  contentType: string;
  contentLength: number;
};
