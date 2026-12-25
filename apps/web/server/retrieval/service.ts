// Retrieval variants intentionally share stable ordering and access guards.
// fallow-ignore-file code-duplication
import { getDb, sql } from "@staaash/db/client";

import { canAccessPrivateNamespace } from "@/server/access";
import { FilesError, type FilesErrorCode } from "@/server/files/errors";
import { filesRepository } from "@/server/files/repository";
import type {
  FilesActor,
  FileSummary,
  FolderSummary,
} from "@/server/files/types";
import type { FavoriteMutationResult, RecentAction } from "./types";

type File = FilesActor & { fileId: string };
type Folder = FilesActor & { folderId: string };

/** Missing, someone else's and trashed items all answer the same. */
const assertUsable = <Item extends FileSummary | FolderSummary>(
  item: Item | null,
  actorUserId: string,
  missing: FilesErrorCode,
  { allowTrashed = false } = {},
) => {
  if (
    !item ||
    !canAccessPrivateNamespace({
      actorUserId,
      namespaceOwnerUserId: item.ownerUserId,
    }) ||
    (item.deletedAt && !allowTrashed)
  ) {
    throw new FilesError(missing);
  }
  // Locked keeps no favorites, so they can't show anywhere else.
  if (item.locked) throw new FilesError("LOCKED_NOT_ALLOWED");
  return item;
};

const assertOwnFile = async ({ actorUserId, fileId }: File) => {
  assertUsable(
    await filesRepository.findFileById(fileId),
    actorUserId,
    "FILE_NOT_FOUND",
  );
};

/** The top folder can't be a favorite. */
const assertOwnFolder = async ({ actorUserId, folderId }: Folder) => {
  const folder = assertUsable(
    await filesRepository.findFolderById(folderId),
    actorUserId,
    "FOLDER_NOT_FOUND",
  );
  if (folder.isFilesRoot) throw new FilesError("FOLDER_ROOT_IMMUTABLE");
};

// Exported for tests, which set the clock.
// fallow-ignore-next-line unused-export
export const createRetrievalService = ({
  now = () => new Date(),
}: { now?: () => Date } = {}) => ({
  async setFileFavorite({
    actorUserId: userId,
    fileId,
    isFavorite,
  }: File & { isFavorite: boolean }): Promise<FavoriteMutationResult> {
    await assertOwnFile({ actorUserId: userId, fileId });

    if (isFavorite) {
      await getDb()
        .insertInto("FavoriteFile")
        .values({ userId, fileId, createdAt: now(), quickAccessPinnedAt: null })
        .onConflict((conflict) =>
          conflict.columns(["userId", "fileId"]).doNothing(),
        )
        .execute();
    } else {
      await getDb()
        .deleteFrom("FavoriteFile")
        .where("userId", "=", userId)
        .where("fileId", "=", fileId)
        .execute();
    }

    return {
      kind: "file",
      id: fileId,
      isFavorite,
      quickAccessPinnedAt: isFavorite ? undefined : null,
    };
  },

  async setFileFavoriteQuickAccess({
    actorUserId: userId,
    fileId,
    quickAccessPinned,
  }: File & { quickAccessPinned: boolean }): Promise<FavoriteMutationResult> {
    await assertOwnFile({ actorUserId: userId, fileId });
    const quickAccessPinnedAt = quickAccessPinned ? now() : null;
    const { numUpdatedRows } = await getDb()
      .updateTable("FavoriteFile")
      .set({ quickAccessPinnedAt })
      .where("userId", "=", userId)
      .where("fileId", "=", fileId)
      .executeTakeFirst();

    if (!numUpdatedRows) {
      throw new FilesError("FILE_NOT_FOUND", "Favorite file does not exist.");
    }

    return { kind: "file", id: fileId, isFavorite: true, quickAccessPinnedAt };
  },

  async setFolderFavorite({
    actorUserId: userId,
    folderId,
    isFavorite,
  }: Folder & { isFavorite: boolean }): Promise<FavoriteMutationResult> {
    await assertOwnFolder({ actorUserId: userId, folderId });

    if (isFavorite) {
      await getDb()
        .insertInto("FavoriteFolder")
        .values({
          userId,
          folderId,
          createdAt: now(),
          quickAccessPinnedAt: null,
        })
        .onConflict((conflict) =>
          conflict.columns(["userId", "folderId"]).doNothing(),
        )
        .execute();
    } else {
      await getDb()
        .deleteFrom("FavoriteFolder")
        .where("userId", "=", userId)
        .where("folderId", "=", folderId)
        .execute();
    }

    return {
      kind: "folder",
      id: folderId,
      isFavorite,
      quickAccessPinnedAt: isFavorite ? undefined : null,
    };
  },

  async setFolderFavoriteQuickAccess({
    actorUserId: userId,
    folderId,
    quickAccessPinned,
  }: Folder & { quickAccessPinned: boolean }): Promise<FavoriteMutationResult> {
    await assertOwnFolder({ actorUserId: userId, folderId });
    const quickAccessPinnedAt = quickAccessPinned ? now() : null;
    const { numUpdatedRows } = await getDb()
      .updateTable("FavoriteFolder")
      .set({ quickAccessPinnedAt })
      .where("userId", "=", userId)
      .where("folderId", "=", folderId)
      .executeTakeFirst();

    if (!numUpdatedRows) {
      throw new FilesError(
        "FOLDER_NOT_FOUND",
        "Favorite folder does not exist.",
      );
    }

    return {
      kind: "folder",
      id: folderId,
      isFavorite: true,
      quickAccessPinnedAt,
    };
  },

  async recordFileAccess({
    actorUserId: userId,
    fileId,
    action,
  }: File & { action: RecentAction }): Promise<void> {
    const found = await filesRepository.findFileById(fileId);
    // Locked keeps no history, so Recent never names what is inside.
    if (found?.locked) return;
    assertUsable(found, userId, "FILE_NOT_FOUND", { allowTrashed: true });

    const latest = { lastInteractedAt: now(), lastAction: action };
    await getDb()
      .insertInto("RecentFile")
      .values({ userId, fileId, ...latest })
      .onConflict((conflict) =>
        conflict.columns(["userId", "fileId"]).doUpdateSet(latest),
      )
      .execute();
  },

  /** One write for a whole upload group; Locked files get no history. */
  async recordFilesAccess({
    actorUserId,
    fileIds,
    action,
  }: FilesActor & { fileIds: string[]; action: RecentAction }) {
    if (fileIds.length === 0) return;
    // One statement reads each file's current state as it writes: a file
    // deleted or moved into Locked since its upload gets no row.
    await sql`
      INSERT INTO "RecentFile" ("id", "userId", "fileId", "lastInteractedAt", "lastAction")
      SELECT gen_random_uuid()::text, ${actorUserId}, f."id", ${now()}, ${action}::"RecentAction"
      FROM "File" f
      LEFT JOIN "Folder" d ON d."id" = f."folderId"
      WHERE f."id" = ANY(${fileIds}::text[])
        AND f."ownerUserId" = ${actorUserId}
        AND NOT COALESCE(d."locked", false)
      ON CONFLICT ("userId", "fileId") DO UPDATE
      SET "lastInteractedAt" = EXCLUDED."lastInteractedAt",
          "lastAction" = EXCLUDED."lastAction"
    `.execute(getDb());
  },

  async recordFolderAccess({
    actorUserId: userId,
    folderId,
    action,
  }: Folder & { action: RecentAction }): Promise<void> {
    const found = await filesRepository.findFolderById(folderId);
    if (found?.locked) return;
    const folder = assertUsable(found, userId, "FOLDER_NOT_FOUND", {
      allowTrashed: true,
    });
    if (folder.isFilesRoot) return;

    const latest = { lastInteractedAt: now(), lastAction: action };
    await getDb()
      .insertInto("RecentFolder")
      .values({ userId, folderId, ...latest })
      .onConflict((conflict) =>
        conflict.columns(["userId", "folderId"]).doUpdateSet(latest),
      )
      .execute();
  },
});

export const retrievalService = createRetrievalService();
