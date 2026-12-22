import { getDb, sql } from "@staaash/db/client";

import { prismaFilesRepository } from "@/server/files/repository";

import type { RetrievalRepository } from "./types";

const createPrismaRetrievalRepository = (): RetrievalRepository => {
  return {
    findFolderById(folderId) {
      return prismaFilesRepository.findFolderById(folderId);
    },

    findFileById(fileId) {
      return prismaFilesRepository.findFileById(fileId);
    },

    async upsertFileFavorite({ userId, fileId, createdAt }) {
      await getDb()
        .insertInto("FavoriteFile")
        .values({ userId, fileId, createdAt, quickAccessPinnedAt: null })
        .onConflict((conflict) =>
          conflict.columns(["userId", "fileId"]).doNothing(),
        )
        .execute();
    },

    async deleteFileFavorite({ userId, fileId }) {
      await getDb()
        .deleteFrom("FavoriteFile")
        .where("userId", "=", userId)
        .where("fileId", "=", fileId)
        .execute();
    },

    async updateFileFavoriteQuickAccess({
      userId,
      fileId,
      quickAccessPinnedAt,
    }) {
      const result = await getDb()
        .updateTable("FavoriteFile")
        .set({ quickAccessPinnedAt })
        .where("userId", "=", userId)
        .where("fileId", "=", fileId)
        .executeTakeFirst();

      return result.numUpdatedRows > 0n;
    },

    async upsertFolderFavorite({ userId, folderId, createdAt }) {
      await getDb()
        .insertInto("FavoriteFolder")
        .values({ userId, folderId, createdAt, quickAccessPinnedAt: null })
        .onConflict((conflict) =>
          conflict.columns(["userId", "folderId"]).doNothing(),
        )
        .execute();
    },

    async deleteFolderFavorite({ userId, folderId }) {
      await getDb()
        .deleteFrom("FavoriteFolder")
        .where("userId", "=", userId)
        .where("folderId", "=", folderId)
        .execute();
    },

    async updateFolderFavoriteQuickAccess({
      userId,
      folderId,
      quickAccessPinnedAt,
    }) {
      const result = await getDb()
        .updateTable("FavoriteFolder")
        .set({ quickAccessPinnedAt })
        .where("userId", "=", userId)
        .where("folderId", "=", folderId)
        .executeTakeFirst();

      return result.numUpdatedRows > 0n;
    },

    async upsertRecentFile({ userId, fileId, lastInteractedAt, lastAction }) {
      await getDb()
        .insertInto("RecentFile")
        .values({ userId, fileId, lastInteractedAt, lastAction })
        .onConflict((conflict) =>
          conflict
            .columns(["userId", "fileId"])
            .doUpdateSet({ lastInteractedAt, lastAction }),
        )
        .execute();
    },

    async upsertRecentFiles({ userId, fileIds, lastInteractedAt, lastAction }) {
      // One statement reads each file's current state as it writes: a file
      // deleted or moved into Locked since its upload gets no row.
      await sql`
        INSERT INTO "RecentFile" ("id", "userId", "fileId", "lastInteractedAt", "lastAction")
        SELECT gen_random_uuid()::text, ${userId}, f."id", ${lastInteractedAt}, ${lastAction}::"RecentAction"
        FROM "File" f
        LEFT JOIN "Folder" d ON d."id" = f."folderId"
        WHERE f."id" = ANY(${fileIds}::text[])
          AND f."ownerUserId" = ${userId}
          AND NOT COALESCE(d."locked", false)
        ON CONFLICT ("userId", "fileId") DO UPDATE
        SET "lastInteractedAt" = EXCLUDED."lastInteractedAt",
            "lastAction" = EXCLUDED."lastAction"
      `.execute(getDb());
    },

    async upsertRecentFolder({
      userId,
      folderId,
      lastInteractedAt,
      lastAction,
    }) {
      await getDb()
        .insertInto("RecentFolder")
        .values({ userId, folderId, lastInteractedAt, lastAction })
        .onConflict((conflict) =>
          conflict
            .columns(["userId", "folderId"])
            .doUpdateSet({ lastInteractedAt, lastAction }),
        )
        .execute();
    },
  };
};

export const prismaRetrievalRepository = createPrismaRetrievalRepository();
