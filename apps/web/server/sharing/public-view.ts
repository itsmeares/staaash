import type { FileSummary } from "@/server/files/types";
import { isPublicShareMimeSafeInline } from "@/server/media/public-share-content-policy";

import type {
  PublicShareResolution,
  PublicUploadLink,
  ShareLinkSummary,
} from "./types";

// Anyone holding a link sees these fields and nothing more: no owner ids,
// storage ids, or paths outside the shared item.

export const toPublicShare = ({
  downloadDisabled,
  expiresAt,
}: Pick<ShareLinkSummary, "downloadDisabled" | "expiresAt">) => ({
  downloadDisabled,
  expiresAt,
});

export const toPublicFile = ({
  id,
  name,
  mimeType,
  sizeBytes,
  viewerKind,
  storageRevision = 0,
  modifiedAt,
}: FileSummary) => ({
  id,
  name,
  mimeType,
  sizeBytes,
  viewerKind,
  // Whether the link hands the browser this type to show, also with downloads
  // off. Photos and videos can have a copy that does when they don't.
  inline: isPublicShareMimeSafeInline(mimeType),
  // Already public as the content ETag; it keeps a replaced file's address new.
  storageRevision,
  modifiedAt,
  // A share page left open from before the update still reads this name.
  updatedAt: modifiedAt,
});

/** An upload only link's title, or the folder's name. Never the owner's. */
export const uploadLinkTitle = ({ share, folder }: PublicUploadLink) =>
  share.uploadTitle ?? folder.name;

/** A share page's data; a locked link says only that it is locked. */
export const toPublicShareView = (resolution: PublicShareResolution) => {
  if (resolution.access.requiresPassword && !resolution.access.isUnlocked) {
    return { kind: "locked" as const };
  }
  if (resolution.kind === "upload") {
    const { share } = resolution;
    return {
      kind: "upload" as const,
      title: uploadLinkTitle(resolution),
      note: share.uploadNote,
      senderName: share.senderName,
      expiresAt: share.expiresAt,
    };
  }
  const share = toPublicShare(resolution.share);
  if (resolution.kind === "file") {
    return {
      kind: "file" as const,
      share,
      file: toPublicFile(resolution.file),
    };
  }
  const { listing } = resolution;
  return {
    kind: "folder" as const,
    share: {
      ...share,
      upload:
        resolution.share.access === "view_upload"
          ? {
              senderName: resolution.share.senderName,
              note: resolution.share.uploadNote,
            }
          : null,
    },
    listing: {
      rootFolderId: listing.rootFolder.id,
      currentFolder: {
        id: listing.currentFolder.id,
        name: listing.currentFolder.name,
      },
      breadcrumbs: listing.breadcrumbs,
      childFolders: listing.childFolders.map(({ id, name, modifiedAt }) => ({
        id,
        name,
        modifiedAt,
        updatedAt: modifiedAt,
      })),
      files: listing.files.map(toPublicFile),
    },
  };
};

export type PublicShareView = ReturnType<typeof toPublicShareView>;
