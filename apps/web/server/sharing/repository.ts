import {
  type Database,
  getDb,
  type Selectable,
  type ShareAccess,
  type ShareSenderName,
  sql,
} from "@staaash/db/client";

import { ShareError } from "./errors";
import type { StoredShareLink } from "./types";

type ShareLinkRecord = Selectable<Database["ShareLink"]>;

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

const createPrismaSharingRepository = (): SharingRepository => {
  return {
    async findShareById(shareId) {
      const shareLink = await getDb()
        .selectFrom("ShareLink")
        .selectAll()
        .where("id", "=", shareId)
        .executeTakeFirst();

      return shareLink ? toStoredShareLink(shareLink) : null;
    },

    async findShareByTokenHash(tokenHash) {
      // A turned-off person's links answer like missing ones, until turned on.
      const shareLink = await getDb()
        .selectFrom("ShareLink")
        .innerJoin("User as creator", "creator.id", "ShareLink.createdByUserId")
        .selectAll("ShareLink")
        .where("ShareLink.tokenHash", "=", tokenHash)
        .where("creator.disabledAt", "is", null)
        .executeTakeFirst();

      return shareLink ? toStoredShareLink(shareLink) : null;
    },

    async listSharesByCreator(createdByUserId, targets) {
      let links = getDb()
        .selectFrom("ShareLink")
        .selectAll()
        .where("createdByUserId", "=", createdByUserId);
      if (targets)
        links = links.where((eb) =>
          eb.or([
            eb("fileId", "in", targets.fileIds),
            eb("folderId", "in", targets.folderIds),
          ]),
        );
      const shareLinks = await links
        .orderBy("revokedAt")
        .orderBy("updatedAt", "desc")
        .execute();

      return shareLinks.map(toStoredShareLink);
    },

    async saveShareForTarget(params) {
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
      const [targetColumn, targetId] =
        targetType === "file"
          ? (["fileId", params.fileId] as const)
          : (["folderId", params.folderId] as const);

      return getDb()
        .transaction()
        .execute(async (tx) => {
          // Two requests at once must not both find no link to replace.
          await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`share-link:${targetId}`}, 0))`.execute(
            tx,
          );
          const existing = params.replaceNewest
            ? await tx
                .selectFrom("ShareLink")
                .select("id")
                .where("createdByUserId", "=", createdByUserId)
                .where("targetType", "=", targetType)
                .where(targetColumn, "=", targetId ?? null)
                .orderBy("createdAt", "desc")
                .orderBy("id", "desc")
                .limit(1)
                .executeTakeFirst()
            : undefined;

          const shareLink = existing
            ? await tx
                .updateTable("ShareLink")
                // A new link counts what it receives from zero.
                .set({
                  ...settings,
                  receivedFiles: 0,
                  receivedBytes: 0n,
                  lastReceivedAt: null,
                })
                .where("id", "=", existing.id)
                .returningAll()
                .executeTakeFirstOrThrow()
            : await tx
                .insertInto("ShareLink")
                .values({
                  createdByUserId,
                  targetType,
                  [targetColumn]: targetId,
                  ...settings,
                })
                .returningAll()
                .executeTakeFirstOrThrow();

          return toStoredShareLink(shareLink);
        });
    },

    async updateShare({ id, whileAccess, ...data }) {
      // A field left out, or undefined, stays as it is.
      let link = getDb()
        .updateTable("ShareLink")
        .set({ updatedAt: new Date(), ...data })
        .where("id", "=", id);
      if (whileAccess) link = link.where("access", "=", whileAccess);
      const shareLink = await link.returningAll().executeTakeFirst();
      if (!shareLink) throw new ShareError("SHARE_CHANGED");

      return toStoredShareLink(shareLink);
    },

    async deleteShare(shareId) {
      await getDb()
        .deleteFrom("ShareLink")
        .where("id", "=", shareId)
        .returning("id")
        .executeTakeFirstOrThrow();
    },
  };
};

export const prismaSharingRepository = createPrismaSharingRepository();
