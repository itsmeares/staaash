import {
  Prisma,
  getPrisma,
  type ShareAccess,
  type ShareSenderName,
} from "@staaash/db/client";

import type { StoredShareLink } from "./types";

const shareLinkSelect = {
  id: true,
  createdByUserId: true,
  targetType: true,
  fileId: true,
  folderId: true,
  tokenLookupKey: true,
  tokenHash: true,
  passwordHash: true,
  downloadDisabled: true,
  access: true,
  uploadTitle: true,
  uploadNote: true,
  senderName: true,
  uploadLimitBytes: true,
  receivedFiles: true,
  receivedBytes: true,
  lastReceivedAt: true,
  expiresAt: true,
  revokedAt: true,
  createdAt: true,
  updatedAt: true,
} satisfies Prisma.ShareLinkSelect;

type ShareLinkRecord = Prisma.ShareLinkGetPayload<{
  select: typeof shareLinkSelect;
}>;

type UploadLinkColumns = {
  uploadTitle: string | null;
  uploadNote: string | null;
  senderName: ShareSenderName;
  uploadLimitBytes: bigint | null;
};

type SaveShareForTargetParams = UploadLinkColumns & {
  createdByUserId: string;
  targetType: "file" | "folder";
  fileId?: string | null;
  folderId?: string | null;
  tokenLookupKey: string;
  tokenHash: string;
  passwordHash: string | null;
  downloadDisabled: boolean;
  access: ShareAccess;
  expiresAt: Date;
  revokedAt?: Date | null;
};

type UpdateShareParams = Partial<UploadLinkColumns> & {
  id: string;
  tokenLookupKey?: string;
  tokenHash?: string;
  passwordHash?: string | null;
  downloadDisabled?: boolean;
  expiresAt?: Date;
  revokedAt?: Date | null;
};

type SharingPrismaClient = Pick<
  ReturnType<typeof getPrisma>,
  "shareLink" | "$transaction" | "$queryRaw"
>;

const toStoredShareLink = (shareLink: ShareLinkRecord): StoredShareLink => ({
  id: shareLink.id,
  createdByUserId: shareLink.createdByUserId,
  targetType: shareLink.targetType,
  fileId: shareLink.fileId,
  folderId: shareLink.folderId,
  tokenLookupKey: shareLink.tokenLookupKey,
  tokenHash: shareLink.tokenHash,
  passwordHash: shareLink.passwordHash,
  downloadDisabled: shareLink.downloadDisabled,
  access: shareLink.access,
  uploadTitle: shareLink.uploadTitle,
  uploadNote: shareLink.uploadNote,
  senderName: shareLink.senderName,
  uploadLimitBytes: shareLink.uploadLimitBytes,
  receivedFiles: shareLink.receivedFiles,
  receivedBytes: shareLink.receivedBytes,
  lastReceivedAt: shareLink.lastReceivedAt,
  expiresAt: shareLink.expiresAt,
  revokedAt: shareLink.revokedAt,
  createdAt: shareLink.createdAt,
  updatedAt: shareLink.updatedAt,
});

export type ShareTargetIds = { fileIds: string[]; folderIds: string[] };

export type SharingRepository = {
  findShareById(shareId: string): Promise<StoredShareLink | null>;
  findShareByFileId(fileId: string): Promise<StoredShareLink | null>;
  findShareByFolderId(folderId: string): Promise<StoredShareLink | null>;
  findShareByTokenLookupKey(
    tokenLookupKey: string,
  ): Promise<StoredShareLink | null>;
  listSharesByCreator(
    createdByUserId: string,
    targets?: ShareTargetIds,
  ): Promise<StoredShareLink[]>;
  saveShareForTarget(
    params: SaveShareForTargetParams,
  ): Promise<StoredShareLink>;
  updateShare(params: UpdateShareParams): Promise<StoredShareLink>;
  deleteShare(shareId: string): Promise<void>;
};

const createPrismaSharingRepository = (
  client?: SharingPrismaClient,
): SharingRepository => {
  const getClient = () =>
    client ?? (getPrisma() as unknown as SharingPrismaClient);

  return {
    async findShareById(shareId) {
      const client = getClient();
      const shareLink = await client.shareLink.findUnique({
        where: {
          id: shareId,
        },
        select: shareLinkSelect,
      });

      return shareLink ? toStoredShareLink(shareLink) : null;
    },

    async findShareByFileId(fileId) {
      const client = getClient();
      const shareLink = await client.shareLink.findUnique({
        where: {
          fileId,
        },
        select: shareLinkSelect,
      });

      return shareLink ? toStoredShareLink(shareLink) : null;
    },

    async findShareByFolderId(folderId) {
      const client = getClient();
      const shareLink = await client.shareLink.findUnique({
        where: {
          folderId,
        },
        select: shareLinkSelect,
      });

      return shareLink ? toStoredShareLink(shareLink) : null;
    },

    async findShareByTokenLookupKey(tokenLookupKey) {
      const client = getClient();
      // A turned-off person's links answer like missing ones, until turned on.
      const shareLink = await client.shareLink.findFirst({
        where: { tokenLookupKey, createdBy: { disabledAt: null } },
        select: shareLinkSelect,
      });

      return shareLink ? toStoredShareLink(shareLink) : null;
    },

    async listSharesByCreator(createdByUserId, targets) {
      const client = getClient();
      // Array parameters keep large folders below the bind-parameter limit.
      const shareLinks = await client.$queryRaw<ShareLinkRecord[]>(Prisma.sql`
        SELECT * FROM "ShareLink"
        WHERE "createdByUserId" = ${createdByUserId}
        ${
          targets
            ? Prisma.sql`AND ("fileId" = ANY(${targets.fileIds}::text[])
                              OR "folderId" = ANY(${targets.folderIds}::text[]))`
            : Prisma.empty
        }
        ORDER BY "revokedAt" ASC, "updatedAt" DESC
      `);

      return shareLinks.map(toStoredShareLink);
    },

    async saveShareForTarget(params) {
      const client = getClient();

      const settings = {
        tokenLookupKey: params.tokenLookupKey,
        tokenHash: params.tokenHash,
        passwordHash: params.passwordHash,
        downloadDisabled: params.downloadDisabled,
        access: params.access,
        uploadTitle: params.uploadTitle,
        uploadNote: params.uploadNote,
        senderName: params.senderName,
        uploadLimitBytes: params.uploadLimitBytes,
        expiresAt: params.expiresAt,
        revokedAt: params.revokedAt ?? null,
      };

      return client.$transaction(async (tx) => {
        const existing =
          params.targetType === "file"
            ? params.fileId
              ? await tx.shareLink.findUnique({
                  where: {
                    fileId: params.fileId,
                  },
                  select: shareLinkSelect,
                })
              : null
            : params.folderId
              ? await tx.shareLink.findUnique({
                  where: {
                    folderId: params.folderId,
                  },
                  select: shareLinkSelect,
                })
              : null;

        const shareLink = existing
          ? await tx.shareLink.update({
              where: {
                id: existing.id,
              },
              // A new link counts what it receives from zero.
              data: {
                ...settings,
                receivedFiles: 0,
                receivedBytes: 0,
                lastReceivedAt: null,
              },
              select: shareLinkSelect,
            })
          : await tx.shareLink.create({
              data: {
                createdByUserId: params.createdByUserId,
                targetType: params.targetType,
                fileId: params.fileId ?? null,
                folderId: params.folderId ?? null,
                ...settings,
              },
              select: shareLinkSelect,
            });

        return toStoredShareLink(shareLink);
      });
    },

    async updateShare(params) {
      const client = getClient();
      const data: Prisma.ShareLinkUpdateInput = {};

      if ("tokenLookupKey" in params && params.tokenLookupKey !== undefined) {
        data.tokenLookupKey = params.tokenLookupKey;
      }

      if ("tokenHash" in params && params.tokenHash !== undefined) {
        data.tokenHash = params.tokenHash;
      }

      if ("passwordHash" in params) {
        data.passwordHash = params.passwordHash;
      }

      if (
        "downloadDisabled" in params &&
        params.downloadDisabled !== undefined
      ) {
        data.downloadDisabled = params.downloadDisabled;
      }

      if ("expiresAt" in params && params.expiresAt !== undefined) {
        data.expiresAt = params.expiresAt;
      }

      if ("revokedAt" in params) {
        data.revokedAt = params.revokedAt;
      }

      for (const key of [
        "uploadTitle",
        "uploadNote",
        "senderName",
        "uploadLimitBytes",
      ] as const) {
        if (params[key] !== undefined)
          Object.assign(data, { [key]: params[key] });
      }

      const shareLink = await client.shareLink.update({
        where: {
          id: params.id,
        },
        data,
        select: shareLinkSelect,
      });

      return toStoredShareLink(shareLink);
    },

    async deleteShare(shareId) {
      const client = getClient();

      await client.shareLink.delete({
        where: {
          id: shareId,
        },
      });
    },
  };
};

export const prismaSharingRepository = createPrismaSharingRepository();
