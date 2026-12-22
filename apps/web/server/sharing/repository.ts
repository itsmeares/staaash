import {
  Prisma,
  getPrisma,
  type ShareAccess,
  type ShareSenderName,
} from "@staaash/db/client";

import { ShareError } from "./errors";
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
  label: true,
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
  /** Reuses the item's newest link, so its address stops working. */
  replaceNewest: boolean;
  /** Left out, a replaced link keeps its name. */
  label?: string | null;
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
  /** Saves only while the link still has this access. */
  whileAccess?: ShareAccess;
  tokenLookupKey?: string;
  tokenHash?: string;
  passwordHash?: string | null;
  downloadDisabled?: boolean;
  access?: ShareAccess;
  label?: string | null;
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
  label: shareLink.label,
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
  findShareByTokenHash(tokenHash: string): Promise<StoredShareLink | null>;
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

    async findShareByTokenHash(tokenHash) {
      const client = getClient();
      // A turned-off person's links answer like missing ones, until turned on.
      const shareLink = await client.shareLink.findFirst({
        where: { tokenHash, createdBy: { disabledAt: null } },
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
        label: params.label,
        uploadTitle: params.uploadTitle,
        uploadNote: params.uploadNote,
        senderName: params.senderName,
        uploadLimitBytes: params.uploadLimitBytes,
        expiresAt: params.expiresAt,
        revokedAt: params.revokedAt ?? null,
      };

      const { createdByUserId, targetType } = params;
      const target =
        targetType === "file"
          ? { createdByUserId, targetType, fileId: params.fileId }
          : { createdByUserId, targetType, folderId: params.folderId };

      return client.$transaction(async (tx) => {
        // Two requests at once must not both find no link to replace.
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`share-link:${target.fileId ?? target.folderId}`}, 0))`;
        const existing = params.replaceNewest
          ? await tx.shareLink.findFirst({
              where: target,
              orderBy: [{ createdAt: "desc" }, { id: "desc" }],
              select: { id: true },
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
                ...target,
                ...settings,
              },
              select: shareLinkSelect,
            });

        return toStoredShareLink(shareLink);
      });
    },

    async updateShare({ id, whileAccess, ...data }) {
      // A field left out, or undefined, stays as it is.
      const [shareLink] = await getClient().shareLink.updateManyAndReturn({
        where: { id, access: whileAccess },
        data,
        select: shareLinkSelect,
      });
      if (!shareLink) throw new ShareError("SHARE_CHANGED");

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
