import { createHash } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

const derivativeMocks = vi.hoisted(() => ({
  findReadyDerivative: vi.fn(),
  scheduleDerivativeGenerate: vi.fn(),
  touchDerivativeShared: vi.fn(),
}));
const settingsMocks = vi.hoisted(() => ({
  getSystemSettings: vi.fn(),
}));
const storageMutationMocks = vi.hoisted(() => ({
  assertStorageEntityReadable: vi.fn(),
  getStorageMutationStateMap: vi.fn(),
}));

// Counting tries needs the database; the Postgres tests cover it.
vi.mock("@/server/auth/wrong-tries", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/auth/wrong-tries")>()),
  claimTry: async () => {},
  clearTries: async () => {},
  clearSignInTries: async () => {},
}));

vi.mock("@staaash/db/media-derivatives", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@staaash/db/media-derivatives")>();
  return {
    ...actual,
    findReadyDerivative: derivativeMocks.findReadyDerivative,
    scheduleDerivativeGenerate: derivativeMocks.scheduleDerivativeGenerate,
    touchDerivativeShared: derivativeMocks.touchDerivativeShared,
  };
});

vi.mock("@/server/settings", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/server/settings")>();
  return {
    ...actual,
    getSystemSettings: settingsMocks.getSystemSettings,
  };
});

vi.mock("@/server/storage-read-guard", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/server/storage-read-guard")>();
  return {
    ...actual,
    assertStorageEntityReadable:
      storageMutationMocks.assertStorageEntityReadable,
    getStorageMutationStateMap: storageMutationMocks.getStorageMutationStateMap,
  };
});

import { authCrypto } from "@/server/auth/crypto";
import { getAuthSecret } from "@/server/settings";
import { buildShareAccessCookie } from "@/server/sharing/access-cookie";
import { StorageEntityUnavailableError } from "@/server/storage-read-guard";
import { createSharingService } from "@/server/sharing/service";
import type { SharingRepository } from "@/server/sharing/repository";
import type { StoredShareLink } from "@/server/sharing/types";
import type { FilesRepository } from "@/server/files/repository";
import type { FolderSummary, StoredFile } from "@/server/files/types";

const fixedNow = new Date("2026-04-01T12:00:00.000Z");

const addDays = (days: number) =>
  new Date(fixedNow.getTime() + days * 24 * 60 * 60 * 1000);

const filesRoot: FolderSummary = {
  id: "root",
  ownerUserId: "user-1",
  ownerStorageId: "alice",
  parentId: null,
  name: "Files",
  isFilesRoot: true,
  isLockedRoot: false,
  locked: false,
  deletedAt: null,
  createdAt: fixedNow,
  updatedAt: fixedNow,
  modifiedAt: fixedNow,
};

const sharedFolder: FolderSummary = {
  id: "folder-shared",
  ownerUserId: "user-1",
  ownerStorageId: "alice",
  parentId: "root",
  name: "Projects",
  isFilesRoot: false,
  isLockedRoot: false,
  locked: false,
  deletedAt: null,
  createdAt: fixedNow,
  updatedAt: fixedNow,
  modifiedAt: fixedNow,
};

const childFolder: FolderSummary = {
  id: "folder-child",
  ownerUserId: "user-1",
  ownerStorageId: "alice",
  parentId: "folder-shared",
  name: "2026",
  isFilesRoot: false,
  isLockedRoot: false,
  locked: false,
  deletedAt: null,
  createdAt: fixedNow,
  updatedAt: fixedNow,
  modifiedAt: fixedNow,
};

const siblingFolder: FolderSummary = {
  id: "folder-sibling",
  ownerUserId: "user-1",
  ownerStorageId: "alice",
  parentId: "root",
  name: "Private",
  isFilesRoot: false,
  isLockedRoot: false,
  locked: false,
  deletedAt: null,
  createdAt: fixedNow,
  updatedAt: fixedNow,
  modifiedAt: fixedNow,
};

const sharedFile: StoredFile = {
  id: "file-shared",
  ownerUserId: "user-1",
  ownerStorageId: "alice",
  folderId: "folder-shared",
  name: "plan.txt",
  storageKey: "files/alice/Projects/plan.txt",
  storageStatus: "available",
  storageCheckedAt: null,
  storageMissingAt: null,
  mimeType: "text/plain",
  locked: false,
  sizeBytes: 120,
  contentChecksum: "abc",
  viewerKind: null,
  deletedAt: null,
  createdAt: fixedNow,
  updatedAt: fixedNow,
  modifiedAt: fixedNow,
};

const childFile: StoredFile = {
  id: "file-child",
  ownerUserId: "user-1",
  ownerStorageId: "alice",
  folderId: "folder-child",
  name: "notes.txt",
  storageKey: "files/alice/Projects/2026/notes.txt",
  storageStatus: "available",
  storageCheckedAt: null,
  storageMissingAt: null,
  mimeType: "text/plain",
  locked: false,
  sizeBytes: 220,
  contentChecksum: "def",
  viewerKind: null,
  deletedAt: null,
  createdAt: fixedNow,
  updatedAt: fixedNow,
  modifiedAt: fixedNow,
};

const smallVideoFile: StoredFile = {
  id: "file-small-video",
  ownerUserId: "user-1",
  ownerStorageId: "alice",
  folderId: "folder-shared",
  name: "clip.mp4",
  storageKey: "files/alice/Projects/clip.mp4",
  storageStatus: "available",
  storageCheckedAt: null,
  storageMissingAt: null,
  mimeType: "video/mp4",
  locked: false,
  sizeBytes: 13 * 1024 * 1024,
  contentChecksum: "video",
  viewerKind: "video",
  deletedAt: null,
  createdAt: fixedNow,
  updatedAt: fixedNow,
  modifiedAt: fixedNow,
};

const createFakeSharingRepository = () => {
  const state: StoredShareLink[] = [];

  const repo: SharingRepository = {
    async findShareById(shareId) {
      return state.find((share) => share.id === shareId) ?? null;
    },
    async findShareByTokenHash(tokenHash) {
      return state.find((share) => share.tokenHash === tokenHash) ?? null;
    },
    async listSharesByCreator(createdByUserId, targets) {
      return state.filter(
        (share) =>
          share.createdByUserId === createdByUserId &&
          (!targets ||
            (share.fileId !== null && targets.fileIds.includes(share.fileId)) ||
            (share.folderId !== null &&
              targets.folderIds.includes(share.folderId))),
      );
    },
    async saveShareForTarget(params) {
      const existing = params.replaceNewest
        ? [...state]
            .reverse()
            .find((share) =>
              params.targetType === "file"
                ? share.fileId === params.fileId
                : share.folderId === params.folderId,
            )
        : undefined;

      if (existing) {
        existing.tokenLookupKey = params.tokenLookupKey;
        existing.tokenHash = params.tokenHash;
        existing.passwordHash = params.passwordHash;
        existing.downloadDisabled = params.downloadDisabled;
        existing.access = params.access;
        existing.label = params.label ?? existing.label;
        existing.uploadTitle = params.uploadTitle;
        existing.uploadNote = params.uploadNote;
        existing.senderName = params.senderName;
        existing.uploadLimitBytes = params.uploadLimitBytes;
        existing.receivedFiles = 0;
        existing.receivedBytes = 0n;
        existing.lastReceivedAt = null;
        existing.expiresAt = params.expiresAt;
        existing.revokedAt = params.revokedAt ?? null;
        existing.updatedAt = fixedNow;
        return existing;
      }

      const share: StoredShareLink = {
        id: `share-${state.length + 1}`,
        createdByUserId: params.createdByUserId,
        targetType: params.targetType,
        fileId: params.fileId ?? null,
        folderId: params.folderId ?? null,
        tokenLookupKey: params.tokenLookupKey,
        tokenHash: params.tokenHash,
        passwordHash: params.passwordHash,
        downloadDisabled: params.downloadDisabled,
        access: params.access,
        label: params.label ?? null,
        uploadTitle: params.uploadTitle,
        uploadNote: params.uploadNote,
        senderName: params.senderName,
        uploadLimitBytes: params.uploadLimitBytes,
        receivedFiles: 0,
        receivedBytes: 0n,
        lastReceivedAt: null,
        expiresAt: params.expiresAt,
        revokedAt: params.revokedAt ?? null,
        createdAt: fixedNow,
        updatedAt: fixedNow,
      };
      state.push(share);
      return share;
    },
    async updateShare(params) {
      const share = state.find((candidate) => candidate.id === params.id);

      if (!share) {
        throw new Error("Share not found");
      }

      if ("tokenLookupKey" in params && params.tokenLookupKey !== undefined) {
        share.tokenLookupKey = params.tokenLookupKey;
      }

      if ("tokenHash" in params && params.tokenHash !== undefined) {
        share.tokenHash = params.tokenHash;
      }

      if ("passwordHash" in params) {
        share.passwordHash = params.passwordHash ?? null;
      }

      if (
        "downloadDisabled" in params &&
        params.downloadDisabled !== undefined
      ) {
        share.downloadDisabled = params.downloadDisabled;
      }

      if ("expiresAt" in params && params.expiresAt !== undefined) {
        share.expiresAt = params.expiresAt;
      }

      if ("revokedAt" in params) {
        share.revokedAt = params.revokedAt ?? null;
      }

      Object.assign(
        share,
        Object.fromEntries(
          Object.entries({
            access: params.access,
            label: params.label,
            uploadTitle: params.uploadTitle,
            uploadNote: params.uploadNote,
            senderName: params.senderName,
            uploadLimitBytes: params.uploadLimitBytes,
          }).filter(([, value]) => value !== undefined),
        ),
      );

      share.updatedAt = fixedNow;
      return share;
    },
    async deleteShare(shareId) {
      const index = state.findIndex((share) => share.id === shareId);

      if (index >= 0) {
        state.splice(index, 1);
      }
    },
  };

  return {
    repo,
    state,
  };
};

const fakeFilesRepo = {
  async ensureFilesRoot() {
    return filesRoot;
  },
  async findFolderById(folderId: string) {
    return (
      [filesRoot, sharedFolder, childFolder, siblingFolder].find(
        (folder) => folder.id === folderId,
      ) ?? null
    );
  },
  async findFileById(fileId: string) {
    return (
      [sharedFile, childFile].find(
        (file) => file.id === fileId && file.storageStatus === "available",
      ) ?? null
    );
  },
  async listFolderAncestors(
    this: FilesRepository,
    ownerUserId: string,
    folderIds: string[],
  ) {
    const folders: FolderSummary[] = [];
    for (const folderId of folderIds) {
      let folder = await this.findFolderById(folderId);
      while (
        folder &&
        folder.ownerUserId === ownerUserId &&
        !folders.some(({ id }) => id === folder!.id)
      ) {
        folders.push(folder);
        folder = folder.parentId
          ? await this.findFolderById(folder.parentId)
          : null;
      }
    }
    return folders;
  },
  async listFolderSubtree(ownerUserId: string, folderId: string) {
    return [filesRoot, sharedFolder, childFolder, siblingFolder].filter(
      (folder) =>
        folder.ownerUserId === ownerUserId &&
        !folder.deletedAt &&
        (folder.id === folderId || folder.parentId === folderId),
    );
  },
  async listFilesInFolders(ownerUserId: string, folderIds: string[]) {
    return [sharedFile, childFile].filter(
      (file) =>
        file.ownerUserId === ownerUserId &&
        !file.deletedAt &&
        file.folderId &&
        folderIds.includes(file.folderId),
    );
  },
  async listChildFolders(ownerUserId: string, parentId: string) {
    return [filesRoot, sharedFolder, childFolder, siblingFolder].filter(
      (folder) =>
        folder.ownerUserId === ownerUserId &&
        folder.parentId === parentId &&
        !folder.deletedAt,
    );
  },
  async listChildFiles(ownerUserId: string, folderId: string) {
    return [sharedFile, childFile].filter(
      (file) =>
        file.ownerUserId === ownerUserId &&
        file.folderId === folderId &&
        !file.deletedAt,
    );
  },
  async listFoldersByOwner() {
    return [filesRoot, sharedFolder, childFolder, siblingFolder];
  },
  async listFilesByIds(ownerUserId: string, fileIds: string[]) {
    return [sharedFile, childFile].filter(
      (file) => file.ownerUserId === ownerUserId && fileIds.includes(file.id),
    );
  },
  async listFilesByOwner() {
    return [sharedFile, childFile].filter(
      (file) => file.storageStatus === "available",
    );
  },
} as unknown as FilesRepository;

const waitForAssertion = async (assertion: () => void) => {
  let lastError: unknown;

  for (let attempt = 0; attempt < 50; attempt += 1) {
    try {
      assertion();
      return;
    } catch (error) {
      lastError = error;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }

  throw lastError;
};

describe("sharing service", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    settingsMocks.getSystemSettings.mockResolvedValue({
      mediaThumbnailsEnabled: true,
      mediaPreviewEnabled: true,
      mediaPreviewGenerateOnShare: true,
      mediaPreviewThresholdBytes: 367001600n,
    });
    derivativeMocks.findReadyDerivative.mockResolvedValue(null);
    derivativeMocks.scheduleDerivativeGenerate.mockResolvedValue({ id: "job" });
    derivativeMocks.touchDerivativeShared.mockResolvedValue(undefined);
    storageMutationMocks.assertStorageEntityReadable.mockResolvedValue(
      undefined,
    );
    storageMutationMocks.getStorageMutationStateMap.mockResolvedValue(
      new Map(),
    );
  });

  it("creates and reissues singleton links for the same target", async () => {
    const sharingRepo = createFakeSharingRepository();
    const service = createSharingService({
      repo: sharingRepo.repo,
      filesRepo: fakeFilesRepo,
      now: () => fixedNow,
    });

    const created = await service.createOrReissueShare({
      actorUserId: "user-1",
      actorRole: "member",
      targetType: "file",
      fileId: sharedFile.id,
      expiresAt: addDays(7),
    });
    const originalTokenLookupKey = created.share.tokenLookupKey;
    const originalShareUrl = created.shareUrl;
    const reissued = await service.createOrReissueShare({
      actorUserId: "user-1",
      actorRole: "member",
      targetType: "file",
      fileId: sharedFile.id,
      expiresAt: addDays(8),
    });

    expect(sharingRepo.state).toHaveLength(1);
    expect(reissued.share.id).toBe(created.share.id);
    expect(reissued.share.tokenLookupKey).not.toBe(originalTokenLookupKey);
    expect(reissued.shareUrl).not.toBe(originalShareUrl);
  });

  it("ends a new link in 30 days when no end date is picked", async () => {
    const created = await createSharingService({
      repo: createFakeSharingRepository().repo,
      filesRepo: fakeFilesRepo,
      now: () => fixedNow,
    }).createOrReissueShare({
      actorUserId: "user-1",
      actorRole: "member",
      targetType: "file",
      fileId: sharedFile.id,
    });

    expect(created.share.expiresAt).toEqual(addDays(30));
  });

  it("makes 16-letter links and still opens links made before them", async () => {
    const sharingRepo = createFakeSharingRepository();
    const service = createSharingService({
      repo: sharingRepo.repo,
      filesRepo: fakeFilesRepo,
      now: () => fixedNow,
    });
    const created = await service.createOrReissueShare({
      actorUserId: "user-1",
      actorRole: "member",
      targetType: "file",
      fileId: childFile.id,
    });

    expect(created.token).toMatch(/^[0-9A-Za-z]{16}$/);
    expect(created.shareUrl.endsWith(`/s/${created.token}`)).toBe(true);
    await expect(
      service.resolvePublicShare({ token: created.token }),
    ).resolves.toMatchObject({ kind: "file" });
    const wrongLetter = created.token[0] === "a" ? "b" : "a";
    await expect(
      service.resolvePublicShare({
        token: wrongLetter + created.token.slice(1),
      }),
    ).rejects.toThrow();

    const legacyKey = "q3Zr8m1Vb0LxY7cKp2NwTd5Hs9AeUo4F";
    const legacyToken = `${legacyKey}.${createHash("sha256")
      .update(await getAuthSecret())
      .update(":share-token:")
      .update(legacyKey)
      .digest("base64url")}`;
    sharingRepo.state[0].tokenLookupKey = legacyKey;
    sharingRepo.state[0].tokenHash = authCrypto.hashOpaqueToken(legacyToken);

    const listed = await service.listOwnedShares({
      actorUserId: "user-1",
      actorRole: "member",
    });
    expect(listed.active[0].shareUrl.endsWith(`/s/${legacyToken}`)).toBe(true);
    await expect(
      service.resolvePublicShare({ token: legacyToken }),
    ).resolves.toMatchObject({ kind: "file" });
  });

  it("resolves a single-file share without reading unrelated files", async () => {
    const sharingRepo = createFakeSharingRepository();
    const filesRepo = { ...fakeFilesRepo };
    const service = createSharingService({
      repo: sharingRepo.repo,
      filesRepo,
      now: () => fixedNow,
    });
    const created = await service.createOrReissueShare({
      actorUserId: "user-1",
      actorRole: "member",
      targetType: "file",
      fileId: childFile.id,
    });
    filesRepo.listFilesByOwner = async () => {
      throw new Error("Public file reads must not load the owner's library");
    };

    const resolved = await service.resolvePublicShare({ token: created.token });
    expect(resolved.kind).toBe("file");
    expect(resolved.share.target.pathLabel).toBe(
      "Files / Projects / 2026 / notes.txt",
    );
    expect(
      await service.getSharedFileDownload({ token: created.token }),
    ).toMatchObject({ file: childFile });
    expect(
      storageMutationMocks.assertStorageEntityReadable,
    ).toHaveBeenCalledWith("file", childFile.id);

    storageMutationMocks.assertStorageEntityReadable.mockRejectedValueOnce(
      new StorageEntityUnavailableError({
        id: "mutation-file",
        kind: "move",
        status: "recovery_required",
      }),
    );
    await expect(
      service.getSharedFileDownload({ token: created.token }),
    ).rejects.toMatchObject({ code: "STORAGE_RECOVERY_REQUIRED", status: 503 });
  });

  it.each([
    "deleted file",
    "deleted ancestor",
    "missing file",
    "foreign owner",
  ])("rejects a single-file share with a %s", async (reason) => {
    const sharingRepo = createFakeSharingRepository();
    const filesRepo = { ...fakeFilesRepo };
    const service = createSharingService({
      repo: sharingRepo.repo,
      filesRepo,
      now: () => fixedNow,
    });
    const created = await service.createOrReissueShare({
      actorUserId: "user-1",
      actorRole: "member",
      targetType: "file",
      fileId: childFile.id,
    });
    filesRepo.findFileById = async () =>
      reason === "missing file"
        ? null
        : {
            ...childFile,
            deletedAt: reason === "deleted file" ? fixedNow : null,
            ownerUserId:
              reason === "foreign owner" ? "user-2" : childFile.ownerUserId,
          };
    filesRepo.listFolderAncestors = async () => [
      filesRoot,
      childFolder,
      siblingFolder,
      {
        ...sharedFolder,
        deletedAt: reason === "deleted ancestor" ? fixedNow : null,
      },
    ];

    await expect(
      service.getSharedFileDownload({ token: created.token }),
    ).rejects.toMatchObject({ code: "SHARE_TARGET_UNAVAILABLE" });
  });

  it("requires password unlock and invalidates access after password rotation", async () => {
    const sharingRepo = createFakeSharingRepository();
    const service = createSharingService({
      repo: sharingRepo.repo,
      filesRepo: fakeFilesRepo,
      now: () => fixedNow,
    });

    const created = await service.createOrReissueShare({
      actorUserId: "user-1",
      actorRole: "member",
      targetType: "folder",
      folderId: sharedFolder.id,
      expiresAt: addDays(5),
      password: "secret-pass",
    });
    const resolvedBeforeUnlock = await service.resolvePublicShare({
      token: created.token,
    });

    expect(resolvedBeforeUnlock.access.requiresPassword).toBe(true);
    expect(resolvedBeforeUnlock.access.isUnlocked).toBe(false);

    const unlocked = await service.unlockShare({
      token: created.token,
      password: "secret-pass",
    });
    const cookie = buildShareAccessCookie({
      shareId: unlocked.share.id,
      tokenLookupKey: unlocked.share.tokenLookupKey,
      accessFingerprint: unlocked.accessFingerprint,
      token: created.token,
    });
    const resolvedAfterUnlock = await service.resolvePublicShare({
      token: created.token,
      shareAccessCookieValue: cookie.value,
    });

    expect(resolvedAfterUnlock.access.isUnlocked).toBe(true);

    await service.updateSharePassword({
      actorUserId: "user-1",
      actorRole: "member",
      shareId: unlocked.share.id,
      password: "next-secret-pass",
    });

    const resolvedAfterRotation = await service.resolvePublicShare({
      token: created.token,
      shareAccessCookieValue: cookie.value,
    });

    expect(resolvedAfterRotation.access.isUnlocked).toBe(false);
  });

  it.each([false, true])(
    "keeps a future expiry when reissuing a link with revoked=%s",
    async (revoked) => {
      const sharingRepo = createFakeSharingRepository();
      const service = createSharingService({
        repo: sharingRepo.repo,
        filesRepo: fakeFilesRepo,
        now: () => fixedNow,
      });
      const created = await service.createOrReissueShare({
        actorUserId: "user-1",
        actorRole: "member",
        targetType: "folder",
        folderId: sharedFolder.id,
        expiresAt: addDays(5),
        downloadDisabled: true,
        password: "secret-pass",
      });

      if (revoked) {
        await service.revokeShare({
          actorUserId: "user-1",
          actorRole: "member",
          shareId: created.share.id,
        });
      }
      const originalTokenLookupKey = created.share.tokenLookupKey;
      const originalPasswordHash = created.share.passwordHash;
      const originalExpiry = created.share.expiresAt.toISOString();

      const reissued = await service.reissueShare({
        actorUserId: "user-1",
        actorRole: "member",
        shareId: created.share.id,
      });

      expect(reissued.share.id).toBe(created.share.id);
      expect(reissued.share.tokenLookupKey).not.toBe(originalTokenLookupKey);
      expect(reissued.share.passwordHash).toBe(originalPasswordHash);
      expect(reissued.share.downloadDisabled).toBe(true);
      expect(reissued.share.expiresAt.toISOString()).toBe(originalExpiry);
      expect(reissued.share.revokedAt).toBeNull();
    },
  );

  it.each([
    { targetType: "file", revoked: false, renewalDay: 2 },
    { targetType: "file", revoked: true, renewalDay: 1 },
    { targetType: "folder", revoked: false, renewalDay: 1 },
    { targetType: "folder", revoked: true, renewalDay: 2 },
  ] as const)(
    "renews expired $targetType links with revoked=$revoked on day $renewalDay",
    async ({ targetType, revoked, renewalDay }) => {
      const sharingRepo = createFakeSharingRepository();
      let currentTime = fixedNow;
      const service = createSharingService({
        repo: sharingRepo.repo,
        filesRepo: fakeFilesRepo,
        now: () => currentTime,
      });
      const created = await service.createOrReissueShare({
        actorUserId: "user-1",
        actorRole: "member",
        targetType,
        ...(targetType === "file"
          ? { fileId: sharedFile.id }
          : { folderId: sharedFolder.id }),
        expiresAt: addDays(1),
        downloadDisabled: true,
        password: "secret-pass",
      });
      const originalPasswordHash = created.share.passwordHash;
      const unlocked = await service.unlockShare({
        token: created.token,
        password: "secret-pass",
      });
      const oldCookie = buildShareAccessCookie({
        shareId: created.share.id,
        tokenLookupKey: created.share.tokenLookupKey,
        accessFingerprint: unlocked.accessFingerprint,
        token: created.token,
      });
      if (revoked) {
        await service.revokeShare({
          actorUserId: "user-1",
          actorRole: "member",
          shareId: created.share.id,
        });
      }
      currentTime = addDays(renewalDay);

      const reissued = await service.reissueShare({
        actorUserId: "user-1",
        actorRole: "member",
        shareId: created.share.id,
      });

      expect(reissued.share.id).toBe(created.share.id);
      expect(reissued.share.expiresAt).toEqual(addDays(renewalDay + 30));
      expect(reissued.share.passwordHash).toBe(originalPasswordHash);
      expect(reissued.share.downloadDisabled).toBe(true);
      expect(reissued.share.revokedAt).toBeNull();
      await expect(
        service.resolvePublicShare({ token: created.token }),
      ).rejects.toMatchObject({ code: "SHARE_NOT_FOUND" });
      const locked = await service.resolvePublicShare({
        token: reissued.token,
        shareAccessCookieValue: oldCookie.value,
      });
      expect(locked.access).toMatchObject({
        requiresPassword: true,
        isUnlocked: false,
      });
      const newUnlock = await service.unlockShare({
        token: reissued.token,
        password: "secret-pass",
      });
      const newCookie = buildShareAccessCookie({
        shareId: reissued.share.id,
        tokenLookupKey: reissued.share.tokenLookupKey,
        accessFingerprint: newUnlock.accessFingerprint,
        token: reissued.token,
      });
      const resolved = await service.resolvePublicShare({
        token: reissued.token,
        shareAccessCookieValue: newCookie.value,
      });
      expect(resolved.access.isUnlocked).toBe(true);
      const download = {
        token: reissued.token,
        shareAccessCookieValue: newCookie.value,
      };
      await expect(
        targetType === "file"
          ? service.getSharedFileDownload(download)
          : service.getSharedNestedFileDownload({
              ...download,
              fileId: sharedFile.id,
            }),
      ).rejects.toMatchObject({ code: "SHARE_DOWNLOAD_DISABLED" });
      const shares = await service.listOwnedShares({
        actorUserId: "user-1",
        actorRole: "member",
      });
      expect(shares.inactive).toHaveLength(0);
      expect(shares.active[0]).toMatchObject({
        id: reissued.share.id,
        status: "active",
        shareUrl: reissued.shareUrl,
      });
      await service.revokeShare({
        actorUserId: "user-1",
        actorRole: "member",
        shareId: reissued.share.id,
      });
      await expect(
        service.resolvePublicShare({ token: reissued.token }),
      ).rejects.toMatchObject({ code: "SHARE_INVALID" });
    },
  );

  it("blocks browsing outside the shared subtree", async () => {
    const sharingRepo = createFakeSharingRepository();
    const service = createSharingService({
      repo: sharingRepo.repo,
      filesRepo: fakeFilesRepo,
      now: () => fixedNow,
    });
    const created = await service.createOrReissueShare({
      actorUserId: "user-1",
      actorRole: "member",
      targetType: "folder",
      folderId: sharedFolder.id,
      expiresAt: addDays(5),
    });
    storageMutationMocks.getStorageMutationStateMap.mockImplementation(
      async (type: string, ids: string[]) =>
        type === "folder" && ids.includes(siblingFolder.id)
          ? new Map([
              [
                siblingFolder.id,
                {
                  id: "private-mutation",
                  kind: "move",
                  status: "recovery_required",
                },
              ],
            ])
          : new Map(),
    );

    await expect(
      service.resolvePublicShare({
        token: created.token,
        requestedFolderId: siblingFolder.id,
      }),
    ).rejects.toMatchObject({
      code: "SHARE_ACCESS_DENIED",
    });
  });

  it("keeps an upload link's folder unreadable and new counts at zero", async () => {
    const sharingRepo = createFakeSharingRepository();
    const service = createSharingService({
      repo: sharingRepo.repo,
      filesRepo: fakeFilesRepo,
      now: () => fixedNow,
    });
    await expect(
      service.createOrReissueShare({
        actorUserId: "user-1",
        actorRole: "member",
        targetType: "file",
        fileId: sharedFile.id,
        access: "upload",
      }),
    ).rejects.toMatchObject({ code: "SHARE_INVALID" });
    const created = await service.createOrReissueShare({
      actorUserId: "user-1",
      actorRole: "member",
      targetType: "folder",
      folderId: sharedFolder.id,
      access: "upload",
      uploadTitle: "  ",
      uploadNote: " Receipts only ",
    });
    expect(created.share).toMatchObject({
      access: "upload",
      uploadTitle: null,
      uploadNote: "Receipts only",
      senderName: "optional",
      receivedFiles: 0,
    });
    expect(derivativeMocks.scheduleDerivativeGenerate).not.toHaveBeenCalled();

    expect(
      await service.resolvePublicShare({
        token: created.token,
        requestedFolderId: childFolder.id,
      }),
    ).toMatchObject({ kind: "upload", folder: { id: sharedFolder.id } });
    await expect(
      service.getSharedNestedFileContent({
        token: created.token,
        fileId: childFile.id,
      }),
    ).rejects.toMatchObject({ code: "SHARE_ACCESS_DENIED" });
    await expect(
      service.createFolderArchive({ token: created.token }),
    ).rejects.toMatchObject({ code: "SHARE_ACCESS_DENIED" });
  });

  it("gives a link that stops being upload only a new address and keeps the rest", async () => {
    const service = createSharingService({
      repo: createFakeSharingRepository().repo,
      filesRepo: fakeFilesRepo,
      now: () => fixedNow,
    });
    const owner = { actorUserId: "user-1", actorRole: "member" } as const;
    const created = await service.createOrReissueShare({
      ...owner,
      targetType: "folder",
      folderId: sharedFolder.id,
      access: "upload",
      label: " Fitters ",
      password: "secret-pass",
      senderName: "required",
      expiresAt: addDays(5),
    });
    const change = (access: "view" | "view_upload" | "upload") =>
      service.updateShare({
        ...owner,
        shareId: created.share.id,
        expiresAt: addDays(5),
        downloadDisabled: false,
        access,
      });

    const opened = await change("view_upload");
    expect(opened.share).toMatchObject({
      id: created.share.id,
      access: "view_upload",
      label: "Fitters",
      senderName: "required",
      passwordHash: expect.any(String),
    });
    const newToken = new URL(opened.shareUrl!).pathname.split("/").pop()!;
    expect(newToken).not.toBe(created.token);
    await expect(
      service.resolvePublicShare({ token: created.token }),
    ).rejects.toMatchObject({ code: "SHARE_NOT_FOUND" });
    expect(await service.resolvePublicShare({ token: newToken })).toMatchObject(
      {
        kind: "folder",
        access: { isUnlocked: false },
        listing: { files: [] },
      },
    );

    // Every other change keeps the address people already have.
    for (const access of ["view", "view_upload", "upload"] as const) {
      expect((await change(access)).shareUrl).toBeUndefined();
      expect(
        await service.resolvePublicShareContext({ token: newToken }),
      ).toMatchObject({ share: { access } });
    }
  });

  it("does not ask for a name when a link starts showing the folder too", async () => {
    const service = createSharingService({
      repo: createFakeSharingRepository().repo,
      filesRepo: fakeFilesRepo,
      now: () => fixedNow,
    });
    const owner = { actorUserId: "user-1", actorRole: "member" } as const;
    const { share } = await service.createOrReissueShare({
      ...owner,
      targetType: "folder",
      folderId: sharedFolder.id,
    });
    const settings = {
      ...owner,
      shareId: share.id,
      expiresAt: addDays(5),
      downloadDisabled: false,
    };
    expect(
      (await service.updateShare({ ...settings, access: "view_upload" })).share
        .senderName,
    ).toBe("off");
    const { share: fileShare } = await service.createOrReissueShare({
      ...owner,
      targetType: "file",
      fileId: sharedFile.id,
    });
    await expect(
      service.updateShare({
        ...settings,
        shareId: fileShare.id,
        access: "view_upload",
      }),
    ).rejects.toMatchObject({ code: "SHARE_INVALID" });
  });

  it("lists a shared folder while one of its files is still being saved", async () => {
    const sharingRepo = createFakeSharingRepository();
    const service = createSharingService({
      repo: sharingRepo.repo,
      filesRepo: fakeFilesRepo,
      now: () => fixedNow,
    });
    const created = await service.createOrReissueShare({
      actorUserId: "user-1",
      actorRole: "member",
      targetType: "folder",
      folderId: sharedFolder.id,
      expiresAt: addDays(5),
    });
    storageMutationMocks.getStorageMutationStateMap.mockImplementation(
      async (entityType: string) =>
        entityType === "file"
          ? new Map([
              [
                sharedFile.id,
                {
                  id: "mutation-1",
                  kind: "file_move",
                  status: "retrying",
                },
              ],
            ])
          : new Map(),
    );

    expect(
      await service.resolvePublicShare({ token: created.token }),
    ).toMatchObject({
      kind: "folder",
      listing: { files: [{ id: sharedFile.id }] },
    });

    // The folder itself, in the middle of a change, still waits.
    storageMutationMocks.getStorageMutationStateMap.mockImplementation(
      async (entityType: string) =>
        entityType === "folder"
          ? new Map([
              [
                sharedFolder.id,
                { id: "mutation-1", kind: "folder_move", status: "retrying" },
              ],
            ])
          : new Map(),
    );
    await expect(
      service.resolvePublicShare({ token: created.token }),
    ).rejects.toMatchObject({
      code: "STORAGE_MUTATION_RECOVERING",
      mutationId: "mutation-1",
      status: 503,
    });
  });

  it("preserves content password, expiry, revocation, and containment checks", async () => {
    const passwordRepo = createFakeSharingRepository();
    const passwordService = createSharingService({
      repo: passwordRepo.repo,
      filesRepo: fakeFilesRepo,
      now: () => fixedNow,
    });
    const passwordShare = await passwordService.createOrReissueShare({
      actorUserId: "user-1",
      actorRole: "member",
      targetType: "file",
      fileId: sharedFile.id,
      expiresAt: addDays(5),
      password: "secret-pass",
    });
    await expect(
      passwordService.getSharedFileContent({ token: passwordShare.token }),
    ).rejects.toMatchObject({ code: "SHARE_PASSWORD_REQUIRED" });

    const expiredRepo = createFakeSharingRepository();
    const expiredService = createSharingService({
      repo: expiredRepo.repo,
      filesRepo: fakeFilesRepo,
      now: () => fixedNow,
    });
    const expiredShare = await expiredService.createOrReissueShare({
      actorUserId: "user-1",
      actorRole: "member",
      targetType: "file",
      fileId: sharedFile.id,
      expiresAt: addDays(1),
    });
    expiredRepo.state[0]!.expiresAt = fixedNow;
    await expect(
      expiredService.getSharedFileContent({ token: expiredShare.token }),
    ).rejects.toMatchObject({ code: "SHARE_EXPIRED" });

    const revokedRepo = createFakeSharingRepository();
    const revokedService = createSharingService({
      repo: revokedRepo.repo,
      filesRepo: fakeFilesRepo,
      now: () => fixedNow,
    });
    const revokedShare = await revokedService.createOrReissueShare({
      actorUserId: "user-1",
      actorRole: "member",
      targetType: "file",
      fileId: sharedFile.id,
      expiresAt: addDays(5),
    });
    await revokedService.revokeShare({
      actorUserId: "user-1",
      actorRole: "member",
      shareId: revokedShare.share.id,
    });
    await expect(
      revokedService.getSharedFileContent({ token: revokedShare.token }),
    ).rejects.toMatchObject({ code: "SHARE_INVALID" });

    const containmentRepo = createFakeSharingRepository();
    const containmentService = createSharingService({
      repo: containmentRepo.repo,
      filesRepo: fakeFilesRepo,
      now: () => fixedNow,
    });
    const containmentShare = await containmentService.createOrReissueShare({
      actorUserId: "user-1",
      actorRole: "member",
      targetType: "folder",
      folderId: sharedFolder.id,
      expiresAt: addDays(5),
    });
    await expect(
      containmentService.getSharedNestedFileContent({
        token: containmentShare.token,
        fileId: "outside-file",
      }),
    ).rejects.toMatchObject({ code: "SHARE_ACCESS_DENIED" });
  });

  it("browses and serves nested files without reading the owner's library", async () => {
    const sharingRepo = createFakeSharingRepository();
    const filesRepo = { ...fakeFilesRepo };
    const service = createSharingService({
      repo: sharingRepo.repo,
      filesRepo,
      now: () => fixedNow,
    });
    const created = await service.createOrReissueShare({
      actorUserId: "user-1",
      actorRole: "member",
      targetType: "folder",
      folderId: sharedFolder.id,
      expiresAt: addDays(5),
    });
    filesRepo.listFoldersByOwner = async () => {
      throw new Error("Unrelated folders must not be loaded");
    };
    filesRepo.listFilesByOwner = async () => {
      throw new Error("Unrelated files must not be loaded");
    };
    const listing = await service.resolvePublicShare({ token: created.token });
    expect(listing).toMatchObject({
      kind: "folder",
      listing: {
        childFolders: [childFolder],
        files: [expect.objectContaining({ id: sharedFile.id })],
      },
    });
    const nested = await service.resolvePublicShare({
      token: created.token,
      requestedFolderId: childFolder.id,
    });
    expect(nested).toMatchObject({
      kind: "folder",
      listing: {
        breadcrumbs: [
          expect.objectContaining({ id: sharedFolder.id }),
          expect.objectContaining({ id: childFolder.id }),
        ],
        files: [expect.objectContaining({ id: childFile.id })],
      },
    });
    expect(
      await service.getSharedNestedFileContent({
        token: created.token,
        fileId: childFile.id,
      }),
    ).toMatchObject({ file: childFile });
    expect(
      await service.getSharedNestedFileDownload({
        token: created.token,
        fileId: childFile.id,
      }),
    ).toMatchObject({ file: childFile });
    expect(
      storageMutationMocks.assertStorageEntityReadable,
    ).toHaveBeenCalledWith("file", childFile.id);
  });

  it("resolves page context without loading folder children", async () => {
    const sharingRepo = createFakeSharingRepository();
    const filesRepo = { ...fakeFilesRepo };
    const service = createSharingService({
      repo: sharingRepo.repo,
      filesRepo,
      now: () => fixedNow,
    });
    const created = await service.createOrReissueShare({
      actorUserId: "user-1",
      actorRole: "member",
      targetType: "folder",
      folderId: sharedFolder.id,
      expiresAt: addDays(5),
    });
    filesRepo.listFoldersByOwner = async () => {
      throw new Error("Unrelated folders");
    };
    filesRepo.listFilesByOwner = async () => {
      throw new Error("Unrelated files");
    };
    filesRepo.listChildFolders = async () => {
      throw new Error("Children not needed");
    };
    filesRepo.listChildFiles = async () => {
      throw new Error("Children not needed");
    };
    expect(
      await service.resolvePublicShareContext({
        token: created.token,
        requestedFolderId: childFolder.id,
      }),
    ).toMatchObject({
      kind: "folder",
      listing: { rootFolder: sharedFolder, currentFolder: childFolder },
    });
  });

  it("rejects empty nested file IDs instead of treating them as a top-level file share", async () => {
    const sharingRepo = createFakeSharingRepository();
    const service = createSharingService({
      repo: sharingRepo.repo,
      filesRepo: fakeFilesRepo,
      now: () => fixedNow,
    });
    const created = await service.createOrReissueShare({
      actorUserId: "user-1",
      actorRole: "member",
      targetType: "file",
      fileId: sharedFile.id,
      expiresAt: addDays(5),
    });
    await expect(
      service.getSharedNestedFileContent({ token: created.token, fileId: "" }),
    ).rejects.toMatchObject({ code: "SHARE_ACCESS_DENIED" });
  });

  it("blocks nested downloads when the requested file or an ancestor is recovering", async () => {
    const sharingRepo = createFakeSharingRepository();
    const service = createSharingService({
      repo: sharingRepo.repo,
      filesRepo: fakeFilesRepo,
      now: () => fixedNow,
    });
    const created = await service.createOrReissueShare({
      actorUserId: "user-1",
      actorRole: "member",
      targetType: "folder",
      folderId: sharedFolder.id,
      expiresAt: addDays(5),
    });
    const blocked = {
      id: "mutation-child",
      kind: "move",
      status: "recovery_required",
    };
    storageMutationMocks.assertStorageEntityReadable.mockImplementation(
      async (type: string, id: string) => {
        if (type === "file" && id === childFile.id)
          throw new StorageEntityUnavailableError(blocked);
      },
    );
    await expect(
      service.getSharedNestedFileDownload({
        token: created.token,
        fileId: childFile.id,
      }),
    ).rejects.toMatchObject({ code: "STORAGE_RECOVERY_REQUIRED" });
    storageMutationMocks.assertStorageEntityReadable.mockResolvedValue(
      undefined,
    );
    storageMutationMocks.getStorageMutationStateMap.mockImplementation(
      async (type: string, ids: string[]) =>
        type === "folder" && ids.includes(childFolder.id)
          ? new Map([[childFolder.id, blocked]])
          : new Map(),
    );
    await expect(
      service.getSharedNestedFileContent({
        token: created.token,
        fileId: childFile.id,
      }),
    ).rejects.toMatchObject({ code: "STORAGE_RECOVERY_REQUIRED" });
  });

  it("returns top-level content policy from its single share resolution", async () => {
    const sharingRepo = createFakeSharingRepository();
    const service = createSharingService({
      repo: sharingRepo.repo,
      filesRepo: fakeFilesRepo,
      now: () => fixedNow,
    });
    const created = await service.createOrReissueShare({
      actorUserId: "user-1",
      actorRole: "member",
      targetType: "file",
      fileId: sharedFile.id,
      expiresAt: addDays(5),
      downloadDisabled: true,
    });
    const resolveSpy = vi.spyOn(sharingRepo.repo, "findShareByTokenHash");

    const result = await service.getSharedFileContent({
      token: created.token,
    });

    expect(resolveSpy).toHaveBeenCalledTimes(1);
    expect(result).toEqual({
      file: sharedFile,
      downloadDisabled: true,
      hasPassword: false,
    });
  });

  it("returns nested content policy from its single share resolution", async () => {
    const sharingRepo = createFakeSharingRepository();
    const service = createSharingService({
      repo: sharingRepo.repo,
      filesRepo: fakeFilesRepo,
      now: () => fixedNow,
    });
    const created = await service.createOrReissueShare({
      actorUserId: "user-1",
      actorRole: "member",
      targetType: "folder",
      folderId: sharedFolder.id,
      expiresAt: addDays(5),
      downloadDisabled: true,
    });
    const resolveSpy = vi.spyOn(sharingRepo.repo, "findShareByTokenHash");

    const result = await service.getSharedNestedFileContent({
      token: created.token,
      fileId: childFile.id,
    });

    expect(resolveSpy).toHaveBeenCalledTimes(1);
    expect(result).toEqual({
      file: childFile,
      downloadDisabled: true,
      hasPassword: false,
    });
  });

  it("preserves unavailable-target rejection for public content", async () => {
    const sharingRepo = createFakeSharingRepository();
    let targetAvailable = true;
    const filesRepo = {
      ...fakeFilesRepo,
      async findFileById(fileId: string) {
        if (fileId === sharedFile.id && !targetAvailable) return null;
        return fakeFilesRepo.findFileById(fileId);
      },
      async listFilesByOwner() {
        return targetAvailable ? [sharedFile, childFile] : [childFile];
      },
    } as unknown as FilesRepository;
    const service = createSharingService({
      repo: sharingRepo.repo,
      filesRepo,
      now: () => fixedNow,
    });
    const created = await service.createOrReissueShare({
      actorUserId: "user-1",
      actorRole: "member",
      targetType: "file",
      fileId: sharedFile.id,
      expiresAt: addDays(5),
    });

    targetAvailable = false;

    await expect(
      service.getSharedFileContent({ token: created.token }),
    ).rejects.toMatchObject({ code: "SHARE_TARGET_UNAVAILABLE" });
  });

  it("answers another member's item and share the same as missing ones", async () => {
    const service = createSharingService({
      repo: createFakeSharingRepository().repo,
      filesRepo: fakeFilesRepo,
      now: () => fixedNow,
    });
    const created = await service.createOrReissueShare({
      actorUserId: "user-1",
      actorRole: "member",
      targetType: "file",
      fileId: sharedFile.id,
      expiresAt: addDays(5),
    });
    const stranger = { actorUserId: "user-2", actorRole: "member" } as const;

    await expect(
      service.createOrReissueShare({
        ...stranger,
        targetType: "file",
        fileId: sharedFile.id,
        expiresAt: addDays(5),
      }),
    ).rejects.toMatchObject({ code: "SHARE_TARGET_UNAVAILABLE" });
    await expect(
      service.updateShare({
        ...stranger,
        shareId: created.share.id,
        expiresAt: addDays(6),
        downloadDisabled: false,
      }),
    ).rejects.toMatchObject({ code: "SHARE_NOT_FOUND" });
  });

  it("queues the existing JPEG thumbnail when a small video is shared", async () => {
    const sharingRepo = createFakeSharingRepository();
    const videoFilesRepo = {
      ...fakeFilesRepo,
      async findFileById(fileId: string) {
        if (fileId === smallVideoFile.id) return smallVideoFile;
        return fakeFilesRepo.findFileById(fileId);
      },
    } as unknown as FilesRepository;
    const service = createSharingService({
      repo: sharingRepo.repo,
      filesRepo: videoFilesRepo,
      now: () => fixedNow,
    });

    await service.createOrReissueShare({
      actorUserId: "user-1",
      actorRole: "member",
      targetType: "file",
      fileId: smallVideoFile.id,
      expiresAt: addDays(7),
    });

    await waitForAssertion(() => {
      expect(derivativeMocks.scheduleDerivativeGenerate).toHaveBeenCalledWith({
        fileId: smallVideoFile.id,
        kind: "thumbnail",
        profile: "thumb-480",
        reason: "share-created",
        now: fixedNow,
      });
    });
    expect(derivativeMocks.scheduleDerivativeGenerate).not.toHaveBeenCalledWith(
      expect.objectContaining({
        fileId: smallVideoFile.id,
        kind: "preview",
      }),
    );
    expect(derivativeMocks.touchDerivativeShared).toHaveBeenCalledWith(
      smallVideoFile.id,
      "thumbnail",
      "thumb-480",
      fixedNow,
    );
  });

  const shareSmallVideo = async () => {
    const sharingRepo = createFakeSharingRepository();
    const service = createSharingService({
      repo: sharingRepo.repo,
      filesRepo: {
        ...fakeFilesRepo,
        async findFileById(fileId: string) {
          if (fileId === smallVideoFile.id) return smallVideoFile;
          return fakeFilesRepo.findFileById(fileId);
        },
      } as unknown as FilesRepository,
      now: () => fixedNow,
    });
    await service.createOrReissueShare({
      actorUserId: "user-1",
      actorRole: "member",
      targetType: "file",
      fileId: smallVideoFile.id,
      expiresAt: addDays(7),
    });
  };

  it("keeps the link picture when shared video copies are off", async () => {
    settingsMocks.getSystemSettings.mockResolvedValueOnce({
      mediaThumbnailsEnabled: true,
      mediaPreviewEnabled: false,
      mediaPreviewGenerateOnShare: false,
      mediaPreviewThresholdBytes: 1n,
    });

    await shareSmallVideo();

    await waitForAssertion(() => {
      expect(derivativeMocks.scheduleDerivativeGenerate).toHaveBeenCalledWith(
        expect.objectContaining({
          fileId: smallVideoFile.id,
          kind: "thumbnail",
        }),
      );
    });
    expect(derivativeMocks.scheduleDerivativeGenerate).not.toHaveBeenCalledWith(
      expect.objectContaining({ kind: "preview" }),
    );
  });

  it("makes only the video copy when thumbnails are off", async () => {
    settingsMocks.getSystemSettings.mockResolvedValueOnce({
      mediaThumbnailsEnabled: false,
      mediaPreviewEnabled: true,
      mediaPreviewGenerateOnShare: true,
      mediaPreviewThresholdBytes: 1n,
    });

    await shareSmallVideo();

    await waitForAssertion(() => {
      expect(derivativeMocks.scheduleDerivativeGenerate).toHaveBeenCalledWith(
        expect.objectContaining({ fileId: smallVideoFile.id, kind: "preview" }),
      );
    });
    expect(derivativeMocks.scheduleDerivativeGenerate).not.toHaveBeenCalledWith(
      expect.objectContaining({ kind: "thumbnail" }),
    );
  });

  it("queues a shared RAW photo's JPEG even when thumbnails are off", async () => {
    settingsMocks.getSystemSettings.mockResolvedValueOnce({
      mediaThumbnailsEnabled: false,
      mediaPreviewEnabled: false,
      mediaPreviewGenerateOnShare: false,
      mediaPreviewThresholdBytes: 1n,
    });
    const rawPhoto: StoredFile = {
      ...smallVideoFile,
      id: "file-raw",
      name: "DSC_0001.NEF",
      storageKey: "files/alice/Projects/DSC_0001.NEF",
      mimeType: "application/octet-stream",
      viewerKind: "image",
    };
    const service = createSharingService({
      repo: createFakeSharingRepository().repo,
      filesRepo: {
        ...fakeFilesRepo,
        async findFileById(fileId: string) {
          if (fileId === rawPhoto.id) return rawPhoto;
          return fakeFilesRepo.findFileById(fileId);
        },
      } as unknown as FilesRepository,
      now: () => fixedNow,
    });

    await service.createOrReissueShare({
      actorUserId: "user-1",
      actorRole: "member",
      targetType: "file",
      fileId: rawPhoto.id,
      expiresAt: addDays(7),
    });

    await waitForAssertion(() => {
      expect(derivativeMocks.scheduleDerivativeGenerate).toHaveBeenCalledWith({
        fileId: rawPhoto.id,
        kind: "photo",
        profile: "photo-jpeg",
        reason: "share-created",
        now: fixedNow,
      });
    });
    expect(derivativeMocks.scheduleDerivativeGenerate).toHaveBeenCalledTimes(1);
  });

  it("queues no thumbnails for a shared folder's files", async () => {
    settingsMocks.getSystemSettings.mockResolvedValueOnce({
      mediaThumbnailsEnabled: true,
      mediaPreviewEnabled: true,
      mediaPreviewGenerateOnShare: true,
      mediaPreviewThresholdBytes: 1n,
    });
    const service = createSharingService({
      repo: createFakeSharingRepository().repo,
      filesRepo: {
        ...fakeFilesRepo,
        async listFilesByOwner() {
          return [smallVideoFile];
        },
      } as unknown as FilesRepository,
      now: () => fixedNow,
    });

    await service.createOrReissueShare({
      actorUserId: "user-1",
      actorRole: "member",
      targetType: "folder",
      folderId: sharedFolder.id,
      expiresAt: addDays(7),
    });

    await waitForAssertion(() => {
      expect(derivativeMocks.scheduleDerivativeGenerate).toHaveBeenCalledWith(
        expect.objectContaining({ fileId: smallVideoFile.id, kind: "preview" }),
      );
    });
    expect(derivativeMocks.scheduleDerivativeGenerate).not.toHaveBeenCalledWith(
      expect.objectContaining({ kind: "thumbnail" }),
    );
  });
});
