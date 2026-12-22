// Share resolution variants intentionally enforce the same download policy.
// fallow-ignore-file code-duplication
import { createHash, createHmac, randomBytes } from "node:crypto";

import { needsPhotoPreview } from "@staaash/config/media-types";
import type { ShareAccess, ShareTargetType } from "@staaash/db/client";
import {
  DERIVATIVE_KIND_THUMBNAIL,
  canHaveThumbnail,
  scheduleDerivativeGenerate,
  touchDerivativeShared,
  findReadyDerivative,
  DERIVATIVE_PROFILE_THUMB,
  DERIVATIVE_KIND_PHOTO,
  DERIVATIVE_KIND_PREVIEW,
  DERIVATIVE_PROFILE_1080P,
  DERIVATIVE_PROFILE_PHOTO,
  isDerivativeKindEnabled,
  type DerivativeKind,
  type DerivativeProfile,
} from "@staaash/db/media-derivatives";

import { canAccessPrivateNamespace } from "@/server/access";
import { authCrypto } from "@/server/auth/crypto";
import { claimTry, clearTries } from "@/server/auth/wrong-tries";
import { shouldGenerateMediaPreview } from "@/server/media/preview-generation-policy";
import { getAuthSecret, getSystemSettings } from "@/server/settings";
import type { FilesRepository } from "@/server/files/repository";
import type { FilesActor } from "@/server/files/types";
import type {
  FileSummary,
  FolderSummary,
  StoredFile,
} from "@/server/files/types";
import {
  buildFilePathLabel,
  buildFolderMap,
  buildFolderPathLabel,
} from "@/server/files/path-labels";
import {
  assertStorageEntityReadable,
  getStorageMutationStateMap,
  StorageEntityUnavailableError,
} from "@/server/storage-read-guard";
import { StorageProtocolNotReadyError } from "@/server/durable-storage-mutation";

import { createSharedFolderArchive } from "./archive";
import {
  buildShareAccessFingerprint,
  verifyShareAccessCookie,
} from "./access-cookie";
import { ShareError } from "./errors";
import type { SharingRepository, ShareTargetIds } from "./repository";
import type {
  PublicShareResolution,
  PublicShareContext,
  ShareDownloadResult,
  ShareFilesLookup,
  ShareLinkStatus,
  ShareLinkSummary,
  ShareTargetSummary,
  StoredShareLink,
  UploadLinkSettings,
} from "./types";
import { SHARE_DEFAULT_LIFETIME_MS } from "./types";

type CreateSharingServiceOptions = {
  repo?: SharingRepository;
  filesRepo?: FilesRepository;
  now?: () => Date;
  crypto?: typeof authCrypto;
  baseUrl?: string;
};

const shareTryKey = (shareId: string) => `share:${shareId}`;

const BASE62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
const SHARE_TOKEN_LENGTH = 16;
// Links made before 16-letter tokens use a 32-character key; they must keep working.
const LEGACY_LOOKUP_KEY_LENGTH = 32;

// The link is derived from a stored key and the server secret, so the share
// list can show it again while a database copy alone cannot open any share.
const buildShareToken = (secret: string, tokenLookupKey: string) => {
  if (tokenLookupKey.length === LEGACY_LOOKUP_KEY_LENGTH) {
    const signature = createHash("sha256")
      .update(secret)
      .update(":share-token:")
      .update(tokenLookupKey)
      .digest("base64url");
    return `${tokenLookupKey}.${signature}`;
  }

  let value = BigInt(
    `0x${createHmac("sha256", secret).update(`share-token:${tokenLookupKey}`).digest("hex")}`,
  );
  let token = "";
  for (let index = 0; index < SHARE_TOKEN_LENGTH; index += 1) {
    token += BASE62[Number(value % 62n)];
    value /= 62n;
  }
  return token;
};

const buildShareUrl = (
  secret: string,
  tokenLookupKey: string,
  baseUrl: string,
) =>
  new URL(
    `/s/${encodeURIComponent(buildShareToken(secret, tokenLookupKey))}`,
    baseUrl,
  ).toString();

// A share never reaches Locked, so a Locked item reads as gone.
const isFolderDeletedInTree = ({
  folder,
  folderMap,
}: {
  folder: FolderSummary;
  folderMap: Map<string, FolderSummary>;
}) => {
  if (folder.locked) return true;
  let current: FolderSummary | undefined = folder;
  const seen = new Set<string>();

  while (current && !seen.has(current.id)) {
    if (current.deletedAt) {
      return true;
    }

    seen.add(current.id);
    current = current.parentId ? folderMap.get(current.parentId) : undefined;
  }

  return false;
};

const isFileDeletedInTree = ({
  file,
  folderMap,
}: {
  file: StoredFile;
  folderMap: Map<string, FolderSummary>;
}) => {
  if (file.deletedAt || file.locked) {
    return true;
  }

  let ancestor = file.folderId ? folderMap.get(file.folderId) : undefined;
  const seen = new Set<string>();

  while (ancestor && !seen.has(ancestor.id)) {
    if (ancestor.deletedAt) {
      return true;
    }

    seen.add(ancestor.id);
    ancestor = ancestor.parentId ? folderMap.get(ancestor.parentId) : undefined;
  }

  return false;
};

const isFolderWithinRoot = ({
  folderId,
  rootFolderId,
  folderMap,
}: {
  folderId: string;
  rootFolderId: string;
  folderMap: Map<string, FolderSummary>;
}) => {
  let current = folderMap.get(folderId);
  const seen = new Set<string>();

  while (current && !seen.has(current.id)) {
    if (current.id === rootFolderId) {
      return true;
    }

    seen.add(current.id);
    current = current.parentId ? folderMap.get(current.parentId) : undefined;
  }

  return false;
};

const toFileSummary = (file: StoredFile): FileSummary => ({
  id: file.id,
  ownerUserId: file.ownerUserId,
  ownerStorageId: file.ownerStorageId,
  folderId: file.folderId,
  name: file.name,
  mimeType: file.mimeType,
  sizeBytes: file.sizeBytes,
  viewerKind: file.viewerKind,
  locked: file.locked,
  storageRevision: file.storageRevision,
  deletedAt: file.deletedAt,
  createdAt: file.createdAt,
  updatedAt: file.updatedAt,
  modifiedAt: file.modifiedAt,
});

const trimmedOrNull = (value: string | null | undefined) =>
  value === undefined ? undefined : value?.trim() || null;

const toUploadColumns = (settings: UploadLinkSettings) => ({
  label: trimmedOrNull(settings.label),
  uploadTitle: trimmedOrNull(settings.uploadTitle),
  uploadNote: trimmedOrNull(settings.uploadNote),
  senderName: settings.senderName,
  uploadLimitBytes:
    settings.uploadLimitBytes === undefined
      ? undefined
      : settings.uploadLimitBytes === null
        ? null
        : BigInt(settings.uploadLimitBytes),
});

const assertUploadTarget = (
  access: ShareAccess,
  targetType: ShareTargetType,
) => {
  if (access !== "view" && targetType !== "folder")
    throw new ShareError("SHARE_INVALID", "Only a folder can take uploads.");
};

// People who already see the folder are not asked who they are at first.
const defaultSenderName = (access: ShareAccess) =>
  access === "view_upload" ? ("off" as const) : ("optional" as const);

/** A new link's upload columns: what was set, and the defaults for the rest. */
const newUploadColumns = (
  access: ShareAccess,
  settings: UploadLinkSettings,
) => {
  const upload = toUploadColumns(settings);
  return {
    label: upload.label,
    uploadTitle: upload.uploadTitle ?? null,
    uploadNote: upload.uploadNote ?? null,
    senderName: upload.senderName ?? defaultSenderName(access),
    uploadLimitBytes: upload.uploadLimitBytes ?? null,
  };
};

const getShareStatus = ({
  share,
  targetUnavailable,
  now,
}: {
  share: StoredShareLink;
  targetUnavailable: boolean;
  now: Date;
}): ShareLinkStatus => {
  if (share.revokedAt) {
    return "revoked";
  }

  if (share.expiresAt.getTime() <= now.getTime()) {
    return "expired";
  }

  if (targetUnavailable) {
    return "target-unavailable";
  }

  return "active";
};

type MediaPreviewSettings = {
  mediaThumbnailsEnabled: boolean;
  mediaPreviewEnabled: boolean;
  mediaPreviewGenerateOnUpload: boolean;
  mediaPreviewGenerateOnFirstView: boolean;
  mediaPreviewGenerateOnShare: boolean;
  mediaPreviewThresholdBytes: bigint;
};

// The thumbnail is the link card picture, so a single shared file gets it
// queued right away. Folder cards show no file picture.
const sharedDerivativesFor = (
  file: StoredFile,
  settings: MediaPreviewSettings,
  targetType: ShareTargetType,
) => [
  ...(targetType === "file" &&
  isDerivativeKindEnabled(settings, DERIVATIVE_KIND_THUMBNAIL) &&
  canHaveThumbnail(file.mimeType, file.name)
    ? [{ kind: DERIVATIVE_KIND_THUMBNAIL, profile: DERIVATIVE_PROFILE_THUMB }]
    : []),
  ...(needsPhotoPreview(file)
    ? [{ kind: DERIVATIVE_KIND_PHOTO, profile: DERIVATIVE_PROFILE_PHOTO }]
    : []),
  ...(file.viewerKind === "video" &&
  shouldGenerateMediaPreview(settings, "share") &&
  BigInt(file.sizeBytes) >= settings.mediaPreviewThresholdBytes
    ? [{ kind: DERIVATIVE_KIND_PREVIEW, profile: DERIVATIVE_PROFILE_1080P }]
    : []),
];

const ensureSharedDerivative = async ({
  fileId,
  kind,
  profile,
  now,
}: {
  fileId: string;
  kind: DerivativeKind;
  profile: DerivativeProfile;
  now: Date;
}) => {
  const existing = await findReadyDerivative(fileId, kind, profile);
  if (!existing) {
    await scheduleDerivativeGenerate({
      fileId,
      kind,
      profile,
      reason: "share-created",
      now,
    });
  }
  await touchDerivativeShared(fileId, kind, profile, now);
};

const schedulePreviewsForShare = async ({
  access,
  targetType,
  file,
  folderId,
  settings,
  files,
  folderMap,
  now,
}: {
  access: ShareAccess;
  targetType: ShareTargetType;
  file: StoredFile | null;
  folderId: string | null;
  settings: MediaPreviewSettings;
  files: StoredFile[];
  folderMap: Map<string, FolderSummary>;
  now: Date;
}): Promise<void> => {
  // Nobody sees an upload link's files, so it makes no previews.
  if (access === "upload") return;
  const sharedFiles =
    targetType === "file"
      ? file
        ? [file]
        : []
      : files.filter(
          (f) =>
            folderId &&
            !f.deletedAt &&
            f.folderId &&
            isFolderWithinRoot({
              folderId: f.folderId,
              rootFolderId: folderId,
              folderMap,
            }),
        );

  await Promise.all(
    sharedFiles.flatMap((f) =>
      sharedDerivativesFor(f, settings, targetType).map((derivative) =>
        ensureSharedDerivative({ fileId: f.id, ...derivative, now }),
      ),
    ),
  );
};

// Test-only dependency-injection seam.
// fallow-ignore-next-line unused-export
export const createSharingService = ({
  repo,
  filesRepo,
  now = () => new Date(),
  crypto = authCrypto,
  baseUrl: _baseUrl,
}: CreateSharingServiceOptions = {}) => {
  const resolveRepo = async (): Promise<SharingRepository> =>
    repo ?? (await import("./repository")).prismaSharingRepository;
  const resolveFilesRepo = async () =>
    filesRepo ??
    (await import("@/server/files/repository")).prismaFilesRepository;
  const resolveSecretAndBaseUrl = async (callerBaseUrl?: string) => {
    const secret = await getAuthSecret();
    const base = callerBaseUrl ?? _baseUrl ?? "http://localhost:3000";
    return { secret, base };
  };

  const findFilesRoot = async (ownerUserId: string) => {
    const repository = await resolveFilesRepo();
    const root = filesRepo
      ? await repository.ensureFilesRoot(ownerUserId)
      : await repository.findFilesRoot?.(ownerUserId);
    if (!root) throw new StorageProtocolNotReadyError();
    return root;
  };

  const assertFoldersReadable = async (folders: FolderSummary[]) => {
    const states = await getStorageMutationStateMap(
      "folder",
      folders.map(({ id }) => id),
    );
    const blocked = states.values().next().value;
    if (blocked) throw new StorageEntityUnavailableError(blocked);
  };

  const resolveFilesState = async (ownerUserId: string) => {
    const activeFilesRepo = await resolveFilesRepo();
    const [filesRoot, folders, files] = await Promise.all([
      findFilesRoot(ownerUserId),
      activeFilesRepo.listFoldersByOwner(ownerUserId, {
        includeDeleted: true,
      }),
      activeFilesRepo.listFilesByOwner(ownerUserId, { includeDeleted: true }),
    ]);

    return {
      filesRoot,
      folders,
      files,
      folderMap: buildFolderMap(folders),
      fileMap: new Map(files.map((file) => [file.id, file])),
    };
  };

  const assertCanManageTarget = (
    actor: FilesActor,
    target: { ownerUserId: string } | null,
  ) => {
    if (!target) {
      throw new ShareError("SHARE_TARGET_UNAVAILABLE");
    }

    if (
      !canAccessPrivateNamespace({
        actorUserId: actor.actorUserId,
        namespaceOwnerUserId: target.ownerUserId,
      }) ||
      actor.actorUserId !== target.ownerUserId
    ) {
      throw new ShareError("SHARE_TARGET_UNAVAILABLE");
    }
  };

  const assertActiveTarget = ({
    targetType,
    file,
    folder,
    folderMap,
  }: {
    targetType: ShareTargetType;
    file?: StoredFile | null;
    folder?: FolderSummary | null;
    folderMap?: Map<string, FolderSummary>;
  }) => {
    if (
      targetType === "file" &&
      (!file || !folderMap || isFileDeletedInTree({ file, folderMap }))
    ) {
      throw new ShareError("SHARE_TARGET_UNAVAILABLE");
    }

    if (
      targetType === "folder" &&
      (!folder || !folderMap || isFolderDeletedInTree({ folder, folderMap }))
    ) {
      throw new ShareError("SHARE_TARGET_UNAVAILABLE");
    }
  };

  const issueTokenPair = async (base: string) => {
    const secret = await getAuthSecret();
    const tokenLookupKey = randomBytes(16).toString("base64url");
    const token = buildShareToken(secret, tokenLookupKey);

    return {
      tokenLookupKey,
      token,
      tokenHash: crypto.hashOpaqueToken(token),
      shareUrl: buildShareUrl(secret, tokenLookupKey, base),
    };
  };

  type TargetSummaryResult = {
    summary: ShareTargetSummary;
    targetUnavailable: boolean;
  };

  // A link whose file or folder is gone still lists, as unavailable.
  const missingTarget = (share: StoredShareLink, id: string | null) => ({
    id: id ?? share.id,
    ownerUserId: share.createdByUserId,
    ownerStorageId: "unknown",
    deletedAt: now(),
  });

  const fileTargetSummary = (
    share: StoredShareLink,
    file: StoredFile | undefined,
    folderMap: Map<string, FolderSummary>,
    filesRoot: FolderSummary,
  ): TargetSummaryResult => {
    if (!file) {
      return {
        summary: {
          ...missingTarget(share, share.fileId),
          targetType: "file",
          name: "Unavailable file",
          folderId: null,
          mimeType: "application/octet-stream",
          sizeBytes: 0,
          pathLabel: "Unavailable file",
        },
        targetUnavailable: true,
      };
    }
    return {
      summary: {
        targetType: "file",
        id: file.id,
        ownerUserId: file.ownerUserId,
        ownerStorageId: file.ownerStorageId,
        name: file.name,
        folderId: file.folderId,
        mimeType: file.mimeType,
        sizeBytes: file.sizeBytes,
        storageRevision: file.storageRevision ?? 0,
        pathLabel: buildFilePathLabel({
          file: toFileSummary(file),
          folderMap,
          filesRoot,
        }),
        deletedAt: file.deletedAt,
      },
      targetUnavailable: isFileDeletedInTree({ file, folderMap }),
    };
  };

  const folderTargetSummary = (
    share: StoredShareLink,
    folder: FolderSummary | undefined,
    folderMap: Map<string, FolderSummary>,
    filesRoot: FolderSummary,
  ): TargetSummaryResult => {
    if (!folder) {
      return {
        summary: {
          ...missingTarget(share, share.folderId),
          targetType: "folder",
          name: "Unavailable folder",
          parentId: null,
          isFilesRoot: false,
          pathLabel: "Unavailable folder",
        },
        targetUnavailable: true,
      };
    }
    return {
      summary: {
        targetType: "folder",
        id: folder.id,
        ownerUserId: folder.ownerUserId,
        ownerStorageId: folder.ownerStorageId,
        name: folder.name,
        parentId: folder.parentId,
        isFilesRoot: folder.isFilesRoot,
        pathLabel: buildFolderPathLabel({ folder, folderMap, filesRoot }),
        deletedAt: folder.deletedAt,
      },
      targetUnavailable: isFolderDeletedInTree({ folder, folderMap }),
    };
  };

  const buildTargetSummary = ({
    share,
    fileMap,
    folderMap,
    filesRoot,
  }: {
    share: StoredShareLink;
    fileMap: Map<string, StoredFile>;
    folderMap: Map<string, FolderSummary>;
    filesRoot: FolderSummary;
  }): TargetSummaryResult =>
    share.targetType === "file"
      ? fileTargetSummary(
          share,
          share.fileId ? fileMap.get(share.fileId) : undefined,
          folderMap,
          filesRoot,
        )
      : folderTargetSummary(
          share,
          share.folderId ? folderMap.get(share.folderId) : undefined,
          folderMap,
          filesRoot,
        );

  const toShareSummary = (
    {
      share,
      target,
      targetUnavailable,
    }: {
      share: StoredShareLink;
      target: ShareTargetSummary;
      targetUnavailable: boolean;
    },
    secret: string,
    base: string,
  ): ShareLinkSummary => ({
    id: share.id,
    createdByUserId: share.createdByUserId,
    targetType: share.targetType,
    fileId: share.fileId,
    folderId: share.folderId,
    shareUrl: buildShareUrl(secret, share.tokenLookupKey, base),
    hasPassword: Boolean(share.passwordHash),
    downloadDisabled: share.downloadDisabled,
    access: share.access,
    label: share.label,
    uploadTitle: share.uploadTitle,
    uploadNote: share.uploadNote,
    senderName: share.senderName,
    uploadLimitBytes:
      share.uploadLimitBytes === null ? null : Number(share.uploadLimitBytes),
    receivedFiles: share.receivedFiles,
    receivedBytes: Number(share.receivedBytes),
    lastReceivedAt: share.lastReceivedAt,
    expiresAt: share.expiresAt,
    revokedAt: share.revokedAt,
    createdAt: share.createdAt,
    updatedAt: share.updatedAt,
    status: getShareStatus({
      share,
      targetUnavailable,
      now: now(),
    }),
    target,
  });

  const getManagedShare = async ({
    actor,
    shareId,
  }: {
    actor: FilesActor;
    shareId: string;
  }) => {
    const share = await (await resolveRepo()).findShareById(shareId);

    if (!share) {
      throw new ShareError("SHARE_NOT_FOUND");
    }

    if (share.createdByUserId !== actor.actorUserId) {
      throw new ShareError("SHARE_NOT_FOUND");
    }

    return share;
  };

  const getValidatedPublicShare = async (token: string) => {
    // hashOpaqueToken reads the secret synchronously, so load it first.
    await getAuthSecret();
    const share = await (
      await resolveRepo()
    ).findShareByTokenHash(crypto.hashOpaqueToken(token));

    if (!share) {
      throw new ShareError("SHARE_NOT_FOUND");
    }

    if (share.revokedAt) {
      throw new ShareError("SHARE_INVALID");
    }

    if (share.expiresAt.getTime() <= now().getTime()) {
      throw new ShareError("SHARE_EXPIRED");
    }

    return share;
  };

  const getAccessState = ({
    share,
    shareAccessCookieValue,
  }: {
    share: StoredShareLink;
    shareAccessCookieValue: string | null | undefined;
  }) => ({
    requiresPassword: Boolean(share.passwordHash),
    isUnlocked:
      !share.passwordHash ||
      verifyShareAccessCookie({
        cookieValue: shareAccessCookieValue,
        shareId: share.id,
        tokenLookupKey: share.tokenLookupKey,
        passwordHash: share.passwordHash,
      }),
  });

  const findPublicTarget = async (share: StoredShareLink) => {
    const repository = await resolveFilesRepo();
    if (share.targetType === "file") {
      return {
        file: await repository.findFileById(share.fileId ?? ""),
        folder: null,
      };
    }
    return {
      file: null,
      folder: await repository.findFolderById(share.folderId ?? ""),
    };
  };

  // Upload only links never read: every path that shows or sends bytes comes
  // through here and is refused unless it asks for the upload page.
  const resolvePublicTarget = async ({
    token,
    shareAccessCookieValue,
    allowUpload = false,
  }: {
    token: string;
    shareAccessCookieValue?: string | null;
    allowUpload?: boolean;
  }) => {
    const share = await getValidatedPublicShare(token);
    if (share.access === "upload" && !allowUpload)
      throw new ShareError("SHARE_ACCESS_DENIED");
    const repository = await resolveFilesRepo();
    const [{ file, folder }, filesRoot] = await Promise.all([
      findPublicTarget(share),
      findFilesRoot(share.createdByUserId),
    ]);
    if ((file ?? folder)?.ownerUserId !== share.createdByUserId)
      throw new ShareError("SHARE_TARGET_UNAVAILABLE");
    const ancestorId =
      share.targetType === "file" ? file!.folderId : folder!.id;
    const folders = ancestorId
      ? await repository.listFolderAncestors(share.createdByUserId, [
          ancestorId,
        ])
      : [];
    const folderMap = buildFolderMap(folders);
    assertActiveTarget({
      targetType: share.targetType,
      file,
      folder,
      folderMap,
    });
    await assertStorageEntityReadable(share.targetType, (file ?? folder)!.id);
    await assertFoldersReadable(folders);
    return {
      share,
      access: getAccessState({ share, shareAccessCookieValue }),
      file,
      folder,
      folderMap,
      filesRoot,
    };
  };

  const findSharedNestedFile = async (
    share: StoredShareLink,
    rootFolderId: string,
    fileId: string,
  ) => {
    const repository = await resolveFilesRepo();
    const file = await repository.findFileById(fileId);
    if (!file || file.ownerUserId !== share.createdByUserId || !file.folderId)
      throw new ShareError("SHARE_ACCESS_DENIED");
    const ancestors = await repository.listFolderAncestors(
      share.createdByUserId,
      [file.folderId],
    );
    const folderMap = buildFolderMap(ancestors);
    if (
      isFileDeletedInTree({ file, folderMap }) ||
      !isFolderWithinRoot({ folderId: file.folderId, rootFolderId, folderMap })
    )
      throw new ShareError("SHARE_ACCESS_DENIED");
    await assertFoldersReadable(ancestors);
    await assertStorageEntityReadable("file", file.id);
    return file;
  };

  const resolvePublicFile = async ({
    token,
    fileId,
    shareAccessCookieValue,
    download = false,
  }: {
    token: string;
    fileId?: string;
    shareAccessCookieValue?: string | null;
    download?: boolean;
  }) => {
    const resolved = await resolvePublicTarget({
      token,
      shareAccessCookieValue,
    });
    if (
      resolved.share.targetType !== (fileId === undefined ? "file" : "folder")
    ) {
      throw new ShareError("SHARE_ACCESS_DENIED");
    }
    if (!resolved.access.isUnlocked)
      throw new ShareError("SHARE_PASSWORD_REQUIRED");
    if (download && resolved.share.downloadDisabled)
      throw new ShareError("SHARE_DOWNLOAD_DISABLED");
    const file =
      fileId === undefined
        ? resolved.file
        : await findSharedNestedFile(
            resolved.share,
            resolved.folder!.id,
            fileId,
          );
    return {
      file: file!,
      downloadDisabled: resolved.share.downloadDisabled,
      hasPassword: Boolean(resolved.share.passwordHash),
    };
  };

  const findPublicFolder = async (
    rootFolder: FolderSummary,
    folderMap: Map<string, FolderSummary>,
    requestedFolderId?: string,
  ) => {
    const repository = await resolveFilesRepo();
    const currentFolderId = requestedFolderId ?? rootFolder.id;
    if (currentFolderId !== rootFolder.id) {
      const ancestors = await repository.listFolderAncestors(
        rootFolder.ownerUserId,
        [currentFolderId],
      );
      for (const folder of ancestors) folderMap.set(folder.id, folder);
    }
    const currentFolder = folderMap.get(currentFolderId);
    if (
      !currentFolder ||
      isFolderDeletedInTree({
        folder: currentFolder,
        folderMap,
      }) ||
      !isFolderWithinRoot({
        folderId: currentFolder.id,
        rootFolderId: rootFolder.id,
        folderMap,
      })
    ) {
      throw new ShareError("SHARE_ACCESS_DENIED");
    }

    await assertFoldersReadable([...folderMap.values()]);
    return currentFolder;
  };

  const findSharedFolders = async (
    ownerUserId: string,
    rootFolderId: string,
  ) => {
    const repository = await resolveFilesRepo();
    const folders = await repository.listFolderSubtree(
      ownerUserId,
      rootFolderId,
    );
    const folderMap = buildFolderMap(folders);
    return folders.filter(
      (folder) =>
        !isFolderDeletedInTree({ folder, folderMap }) &&
        isFolderWithinRoot({ folderId: folder.id, rootFolderId, folderMap }),
    );
  };

  const buildPublicBreadcrumbs = (
    rootFolder: FolderSummary,
    currentFolder: FolderSummary,
    folderMap: Map<string, FolderSummary>,
    token: string,
  ) => {
    const breadcrumbs: Array<{ id: string; name: string; href: string }> = [];
    const trail: FolderSummary[] = [];
    let pointer: FolderSummary | undefined = currentFolder;
    const seen = new Set<string>();

    while (pointer && !seen.has(pointer.id)) {
      trail.unshift(pointer);
      seen.add(pointer.id);

      if (pointer.id === rootFolder.id) {
        break;
      }

      pointer = pointer.parentId ? folderMap.get(pointer.parentId) : undefined;
    }

    for (const folder of trail) {
      breadcrumbs.push({
        id: folder.id,
        name: folder.name,
        href:
          folder.id === rootFolder.id
            ? `/s/${encodeURIComponent(token)}`
            : `/s/${encodeURIComponent(token)}/f/${folder.id}`,
      });
    }

    return breadcrumbs;
  };

  const resolvePublicContext = async ({
    token,
    requestedFolderId,
    shareAccessCookieValue,
    baseUrl,
  }: {
    token: string;
    requestedFolderId?: string;
    shareAccessCookieValue?: string | null;
    baseUrl?: string;
  }): Promise<{
    context: PublicShareContext;
    folderMap: Map<string, FolderSummary>;
  }> => {
    const rootState = await resolvePublicTarget({
      token,
      shareAccessCookieValue,
      allowUpload: true,
    });
    const { share, access } = rootState;
    const target = buildTargetSummary({
      share,
      fileMap: new Map(
        rootState.file ? [[rootState.file.id, rootState.file]] : [],
      ),
      folderMap: rootState.folderMap,
      filesRoot: rootState.filesRoot,
    });
    const { secret, base } = await resolveSecretAndBaseUrl(baseUrl);
    const shareSummary = toShareSummary(
      { share, target: target.summary, targetUnavailable: false },
      secret,
      base,
    );
    if (share.access === "upload") {
      return {
        context: {
          kind: "upload",
          share: shareSummary,
          access,
          folder: rootState.folder!,
        },
        folderMap: rootState.folderMap,
      };
    }
    if (share.targetType === "file") {
      return {
        context: {
          kind: "file",
          share: shareSummary,
          access,
          file: toFileSummary(rootState.file!),
        },
        folderMap: rootState.folderMap,
      };
    }
    const rootFolder = rootState.folder!;
    const currentFolder = await findPublicFolder(
      rootFolder,
      rootState.folderMap,
      requestedFolderId,
    );
    return {
      context: {
        kind: "folder",
        share: shareSummary,
        access,
        listing: { rootFolder, currentFolder },
      },
      folderMap: rootState.folderMap,
    };
  };

  const resolveOwnedShares = async (
    ownerUserId: string,
    baseUrl?: string,
    targets?: ShareTargetIds,
  ) => {
    const repository = await resolveFilesRepo();
    const [shares, filesRoot] = await Promise.all([
      (await resolveRepo()).listSharesByCreator(ownerUserId, targets),
      findFilesRoot(ownerUserId),
    ]);
    const files = await repository.listFilesByIds(
      ownerUserId,
      shares.flatMap((share) => (share.fileId ? [share.fileId] : [])),
      { includeDeleted: true, includeMissing: true },
    );
    const folders = await repository.listFolderAncestors(ownerUserId, [
      ...shares.flatMap((share) => (share.folderId ? [share.folderId] : [])),
      ...files.flatMap((file) => (file.folderId ? [file.folderId] : [])),
    ]);
    const folderMap = buildFolderMap(folders);
    const fileMap = new Map(files.map((file) => [file.id, file]));
    const { secret, base } = await resolveSecretAndBaseUrl(baseUrl);
    const summaries = shares.map((share) => {
      const target = buildTargetSummary({
        share,
        fileMap,
        folderMap,
        filesRoot,
      });
      return toShareSummary(
        {
          share,
          target: target.summary,
          targetUnavailable: target.targetUnavailable,
        },
        secret,
        base,
      );
    });
    return {
      active: summaries.filter((share) => share.status === "active"),
      inactive: summaries.filter((share) => share.status !== "active"),
    };
  };

  const schedulePreviewsForFolder = async (
    share: StoredShareLink,
    access: ShareAccess,
  ) => {
    const { files, folderMap } = await resolveFilesState(share.createdByUserId);
    await schedulePreviewsForShare({
      access,
      targetType: share.targetType,
      file: null,
      folderId: share.folderId,
      settings: await getSystemSettings(),
      files,
      folderMap,
      now: now(),
    });
  };

  return {
    /** A new link. `addLink` keeps the item's other links as they are. */
    async createOrReissueShare({
      actorUserId,
      actorRole,
      targetType,
      fileId,
      folderId,
      expiresAt,
      downloadDisabled = false,
      password,
      access = "view",
      addLink = false,
      baseUrl,
      ...uploadSettings
    }: FilesActor &
      UploadLinkSettings & {
        addLink?: boolean;
        targetType: ShareTargetType;
        fileId?: string | null;
        folderId?: string | null;
        expiresAt?: Date;
        downloadDisabled?: boolean;
        password?: string | null;
        access?: ShareAccess;
        baseUrl?: string;
      }) {
      assertUploadTarget(access, targetType);
      const filesRepo = await resolveFilesRepo();
      const actor = { actorUserId, actorRole };
      const settings = await getSystemSettings();
      const effectiveExpiresAt =
        expiresAt ?? new Date(now().getTime() + SHARE_DEFAULT_LIFETIME_MS);

      if (effectiveExpiresAt.getTime() <= now().getTime()) {
        throw new ShareError(
          "SHARE_INVALID",
          "Share expiry must be in the future.",
        );
      }

      const filesState = await resolveFilesState(actorUserId);
      const { folderMap } = filesState;
      const file =
        targetType === "file" && fileId
          ? await filesRepo.findFileById(fileId)
          : null;
      const folder =
        targetType === "folder" && folderId
          ? await filesRepo.findFolderById(folderId)
          : null;

      assertCanManageTarget(actor, file ?? folder);
      assertActiveTarget({
        targetType,
        file,
        folder,
        folderMap,
      });

      const { base } = await resolveSecretAndBaseUrl(baseUrl);
      const issued = await issueTokenPair(base);
      const passwordHash = password
        ? await crypto.hashPassword(password)
        : null;

      const savedShare = await (
        await resolveRepo()
      ).saveShareForTarget({
        replaceNewest: !addLink,
        createdByUserId: actorUserId,
        targetType,
        // Only the item checked above; a request may name another one too.
        fileId: file?.id ?? null,
        folderId: folder?.id ?? null,
        tokenLookupKey: issued.tokenLookupKey,
        tokenHash: issued.tokenHash,
        passwordHash,
        downloadDisabled,
        access,
        ...newUploadColumns(access, uploadSettings),
        expiresAt: effectiveExpiresAt,
        revokedAt: null,
      });
      // The link may be an older one made again, with a new password.
      await clearTries(shareTryKey(savedShare.id));

      const scheduling = schedulePreviewsForShare({
        access,
        targetType,
        file,
        folderId: folderId ?? null,
        settings,
        files: filesState.files,
        folderMap,
        now: now(),
      }).catch((err: unknown) => {
        console.error("[sharing] Failed to schedule preview generation.", err);
      });
      if (targetType === "file") await scheduling;

      return {
        share: savedShare,
        shareUrl: issued.shareUrl,
        token: issued.token,
      };
    },

    async listOwnedShares({
      actorUserId,
      baseUrl,
      targets,
    }: FilesActor & { baseUrl?: string; targets?: ShareTargetIds }) {
      return resolveOwnedShares(actorUserId, baseUrl, targets);
    },

    async getFilesShareLookup({
      actorUserId,
      currentFolderId,
      childFolderIds,
      fileIds,
      baseUrl,
    }: FilesActor & {
      currentFolderId: string;
      childFolderIds: string[];
      fileIds: string[];
      baseUrl?: string;
    }): Promise<ShareFilesLookup> {
      const grouped = await resolveOwnedShares(actorUserId, baseUrl, {
        folderIds: [currentFolderId, ...childFolderIds],
        fileIds,
      });
      const shares = [...grouped.active, ...grouped.inactive].sort(
        (a, b) => a.createdAt.getTime() - b.createdAt.getTime(),
      );
      const sharesByFolderId: Record<string, ShareLinkSummary[]> = {};
      const sharesByFileId: Record<string, ShareLinkSummary[]> = {};
      for (const share of shares) {
        if (share.folderId)
          (sharesByFolderId[share.folderId] ??= []).push(share);
        if (share.fileId) (sharesByFileId[share.fileId] ??= []).push(share);
      }

      return {
        currentFolderShares: sharesByFolderId[currentFolderId] ?? [],
        sharesByFolderId,
        sharesByFileId,
      };
    },

    /**
     * Saves a link's settings. A link that stops being upload only gets a new
     * address in the same write: people who could only send files must never
     * see the folder through the address they already have.
     */
    async updateShare({
      actorUserId,
      actorRole,
      shareId,
      expiresAt,
      downloadDisabled,
      access,
      baseUrl,
      ...uploadSettings
    }: FilesActor &
      UploadLinkSettings & {
        shareId: string;
        expiresAt: Date;
        downloadDisabled: boolean;
        access?: ShareAccess;
        baseUrl?: string;
      }) {
      if (expiresAt.getTime() <= now().getTime()) {
        throw new ShareError(
          "SHARE_INVALID",
          "Share expiry must be in the future.",
        );
      }

      const share = await getManagedShare({
        actor: {
          actorUserId,
          actorRole,
        },
        shareId,
      });

      const columns = toUploadColumns(uploadSettings);
      const repository = await resolveRepo();
      if (access === undefined || access === share.access) {
        return {
          share: await repository.updateShare({
            id: share.id,
            expiresAt,
            downloadDisabled,
            ...columns,
          }),
        };
      }

      assertUploadTarget(access, share.targetType);
      const { base } = await resolveSecretAndBaseUrl(baseUrl);
      const issued =
        share.access === "upload" ? await issueTokenPair(base) : null;
      const updated = await repository.updateShare({
        id: share.id,
        // The address was chosen for the access read above.
        whileAccess: share.access,
        expiresAt,
        downloadDisabled,
        access,
        tokenLookupKey: issued?.tokenLookupKey,
        tokenHash: issued?.tokenHash,
        ...columns,
        senderName:
          columns.senderName ??
          (share.senderName === "required"
            ? "required"
            : defaultSenderName(access)),
      });
      if (issued) {
        // Nobody could see the files until now, so they had no previews made.
        void schedulePreviewsForFolder(share, access).catch((err: unknown) => {
          console.error(
            "[sharing] Failed to schedule preview generation.",
            err,
          );
        });
      }
      return { share: updated, shareUrl: issued?.shareUrl };
    },

    async updateSharePassword({
      actorUserId,
      actorRole,
      shareId,
      password,
    }: FilesActor & {
      shareId: string;
      password: string | null;
    }) {
      const share = await getManagedShare({
        actor: {
          actorUserId,
          actorRole,
        },
        shareId,
      });

      const updated = await (
        await resolveRepo()
      ).updateShare({
        id: share.id,
        passwordHash: password ? await crypto.hashPassword(password) : null,
      });
      await clearTries(shareTryKey(share.id));
      return updated;
    },

    async reissueShare({
      actorUserId,
      actorRole,
      shareId,
      baseUrl,
    }: FilesActor & {
      shareId: string;
      baseUrl?: string;
    }) {
      const share = await getManagedShare({
        actor: {
          actorUserId,
          actorRole,
        },
        shareId,
      });
      const { folderMap } = await resolveFilesState(actorUserId);
      const filesRepo = await resolveFilesRepo();
      const file =
        share.targetType === "file" && share.fileId
          ? await filesRepo.findFileById(share.fileId)
          : null;
      const folder =
        share.targetType === "folder" && share.folderId
          ? await filesRepo.findFolderById(share.folderId)
          : null;

      assertActiveTarget({
        targetType: share.targetType,
        file,
        folder,
        folderMap,
      });

      const { base } = await resolveSecretAndBaseUrl(baseUrl);
      const issued = await issueTokenPair(base);
      const issuedAt = now();
      const expiresAt =
        share.expiresAt.getTime() <= issuedAt.getTime()
          ? new Date(issuedAt.getTime() + SHARE_DEFAULT_LIFETIME_MS)
          : undefined;
      const reissuedShare = await (
        await resolveRepo()
      ).updateShare({
        id: share.id,
        tokenLookupKey: issued.tokenLookupKey,
        tokenHash: issued.tokenHash,
        expiresAt,
        revokedAt: null,
      });

      return {
        share: reissuedShare,
        shareUrl: issued.shareUrl,
        token: issued.token,
      };
    },

    async revokeShare({
      actorUserId,
      actorRole,
      shareId,
    }: FilesActor & {
      shareId: string;
    }) {
      const share = await getManagedShare({
        actor: {
          actorUserId,
          actorRole,
        },
        shareId,
      });

      return (await resolveRepo()).updateShare({
        id: share.id,
        revokedAt: now(),
      });
    },

    async deleteShare({
      actorUserId,
      actorRole,
      shareId,
    }: FilesActor & {
      shareId: string;
    }) {
      await getManagedShare({
        actor: {
          actorUserId,
          actorRole,
        },
        shareId,
      });
      await (await resolveRepo()).deleteShare(shareId);
    },

    async unlockShare({
      token,
      password,
    }: {
      token: string;
      password: string;
    }) {
      const share = await getValidatedPublicShare(token);

      if (!share.passwordHash) {
        throw new ShareError("SHARE_INVALID");
      }

      // Counted per link: anyone with the link may try, from anywhere.
      await claimTry(shareTryKey(share.id), now());
      if (!(await crypto.verifyPassword(password, share.passwordHash))) {
        throw new ShareError("SHARE_PASSWORD_INVALID");
      }
      await clearTries(shareTryKey(share.id));

      return {
        share,
        accessFingerprint: buildShareAccessFingerprint({
          shareId: share.id,
          tokenLookupKey: share.tokenLookupKey,
          passwordHash: share.passwordHash,
        }),
      };
    },

    /** The live, unlocked link that takes files, and the folder a visitor's file goes to. */
    async resolveUploadTarget({
      token,
      shareAccessCookieValue,
      folderId,
    }: {
      token: string;
      shareAccessCookieValue?: string | null;
      folderId?: string;
    }) {
      const resolved = await resolvePublicTarget({
        token,
        shareAccessCookieValue,
        allowUpload: true,
      });
      if (resolved.share.access === "view")
        throw new ShareError("SHARE_ACCESS_DENIED");
      if (!resolved.access.isUnlocked)
        throw new ShareError("SHARE_PASSWORD_REQUIRED");
      const rootFolder = resolved.folder!;
      return {
        share: resolved.share,
        rootFolder,
        targetFolder: await findPublicFolder(
          rootFolder,
          resolved.folderMap,
          folderId,
        ),
      };
    },

    async resolvePublicShareContext(input: {
      token: string;
      requestedFolderId?: string;
      shareAccessCookieValue?: string | null;
      baseUrl?: string;
    }): Promise<PublicShareContext> {
      return (await resolvePublicContext(input)).context;
    },

    async resolvePublicShare({
      token,
      requestedFolderId,
      shareAccessCookieValue,
      baseUrl,
    }: {
      token: string;
      requestedFolderId?: string;
      shareAccessCookieValue?: string | null;
      baseUrl?: string;
    }): Promise<PublicShareResolution> {
      const { context, folderMap } = await resolvePublicContext({
        token,
        requestedFolderId,
        shareAccessCookieValue,
        baseUrl,
      });
      if (context.kind !== "folder") return context;
      const { rootFolder, currentFolder } = context.listing;
      const { access } = context;
      const filesRepo = await resolveFilesRepo();
      const breadcrumbs = buildPublicBreadcrumbs(
        rootFolder,
        currentFolder,
        folderMap,
        token,
      );

      // An item still being saved is listed too; opening it waits until it is
      // done. One busy file must not close the whole folder to visitors.
      const [childFolders, files] = access.isUnlocked
        ? await Promise.all([
            filesRepo
              .listChildFolders(context.share.createdByUserId, currentFolder.id)
              .then((folders) => folders.filter((folder) => !folder.locked)),
            filesRepo.listChildFiles(
              context.share.createdByUserId,
              currentFolder.id,
              {
                includeMissing: true,
              },
            ),
          ])
        : [[], []];
      return {
        kind: "folder",
        share: context.share,
        access,
        listing: {
          rootFolder: rootFolder!,
          currentFolder,
          breadcrumbs,
          childFolders,
          files: files.map(toFileSummary),
        },
      };
    },

    async getSharedFileDownload(input: {
      token: string;
      shareAccessCookieValue?: string | null;
    }): Promise<ShareDownloadResult> {
      const { file } = await resolvePublicFile({ ...input, download: true });
      return {
        file,
        contentType: file.mimeType || "application/octet-stream",
        contentLength: file.sizeBytes,
      };
    },

    async getSharedNestedFileDownload(input: {
      token: string;
      fileId: string;
      shareAccessCookieValue?: string | null;
    }): Promise<ShareDownloadResult> {
      const { file } = await resolvePublicFile({ ...input, download: true });
      return {
        file,
        contentType: file.mimeType || "application/octet-stream",
        contentLength: file.sizeBytes,
      };
    },

    async createFolderArchive(input: {
      token: string;
      shareAccessCookieValue?: string | null;
    }) {
      const resolved = await resolvePublicTarget(input);
      if (resolved.share.targetType !== "folder")
        throw new ShareError("SHARE_ACCESS_DENIED");
      if (!resolved.access.isUnlocked)
        throw new ShareError("SHARE_PASSWORD_REQUIRED");
      if (resolved.share.downloadDisabled)
        throw new ShareError("SHARE_DOWNLOAD_DISABLED");
      const repository = await resolveFilesRepo();
      const folders = await findSharedFolders(
        resolved.share.createdByUserId,
        resolved.folder!.id,
      );
      const files = await repository.listFilesInFolders(
        resolved.share.createdByUserId,
        folders.map(({ id }) => id),
      );
      return createSharedFolderArchive({
        rootFolder: resolved.folder!,
        folders,
        files,
      });
    },

    async getSharedFileContent(input: {
      token: string;
      shareAccessCookieValue?: string | null;
    }) {
      return resolvePublicFile(input);
    },

    async getSharedNestedFileContent(input: {
      token: string;
      fileId: string;
      shareAccessCookieValue?: string | null;
    }) {
      return resolvePublicFile(input);
    },
  };
};

export const sharingService = createSharingService();
