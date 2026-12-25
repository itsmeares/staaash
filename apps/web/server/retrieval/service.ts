// Retrieval variants intentionally share stable ordering and access guards.
// fallow-ignore-file code-duplication
import { getDb, sql } from "@staaash/db/client";

import { canAccessPrivateNamespace } from "@/server/access";
import { FilesError } from "@/server/files/errors";
import { filesRepository } from "@/server/files/repository";
import type {
  FilesActor,
  FileSummary,
  FolderSummary,
} from "@/server/files/types";
import type { FavoriteMutationResult, RecentAction } from "./types";

type FileFavoriteInput = FilesActor & {
  fileId: string;
  isFavorite: boolean;
};

type FileQuickAccessInput = FilesActor & {
  fileId: string;
  quickAccessPinned: boolean;
};

type FolderFavoriteInput = FilesActor & {
  folderId: string;
  isFavorite: boolean;
};

type FolderQuickAccessInput = FilesActor & {
  folderId: string;
  quickAccessPinned: boolean;
};

type FileAccessInput = FilesActor & {
  fileId: string;
  action: RecentAction;
};

type FolderAccessInput = FilesActor & {
  folderId: string;
  action: RecentAction;
};

const assertFolderAccess = (
  actor: FilesActor,
  folder: FolderSummary | null,
) => {
  if (!folder) {
    throw new FilesError("FOLDER_NOT_FOUND");
  }

  if (
    !canAccessPrivateNamespace({
      actorUserId: actor.actorUserId,
      namespaceOwnerUserId: folder.ownerUserId,
    })
  ) {
    throw new FilesError("FOLDER_NOT_FOUND");
  }
  // Locked keeps no favorites, so they can't show anywhere else.
  if (folder.locked) throw new FilesError("LOCKED_NOT_ALLOWED");

  return folder;
};

const assertFileAccess = (actor: FilesActor, file: FileSummary | null) => {
  if (!file) {
    throw new FilesError("FILE_NOT_FOUND");
  }

  if (
    !canAccessPrivateNamespace({
      actorUserId: actor.actorUserId,
      namespaceOwnerUserId: file.ownerUserId,
    })
  ) {
    throw new FilesError("FILE_NOT_FOUND");
  }
  if (file.locked) throw new FilesError("LOCKED_NOT_ALLOWED");

  return file;
};

const assertActiveFolder = (folder: FolderSummary) => {
  if (folder.deletedAt) {
    throw new FilesError("FOLDER_NOT_FOUND");
  }

  return folder;
};

const assertActiveFile = (file: FileSummary) => {
  if (file.deletedAt) {
    throw new FilesError("FILE_NOT_FOUND");
  }

  return file;
};

const findOwnFile = async (actor: FilesActor, fileId: string) =>
  assertActiveFile(
    assertFileAccess(actor, await filesRepository.findFileById(fileId)),
  );

/** The top folder can't be a favorite. */
const findOwnFolder = async (actor: FilesActor, folderId: string) => {
  const folder = assertActiveFolder(
    assertFolderAccess(actor, await filesRepository.findFolderById(folderId)),
  );
  if (folder.isFilesRoot) throw new FilesError("FOLDER_ROOT_IMMUTABLE");
  return folder;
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
  }: FileFavoriteInput): Promise<FavoriteMutationResult> {
    await findOwnFile({ actorUserId: userId }, fileId);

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
  }: FileQuickAccessInput): Promise<FavoriteMutationResult> {
    await findOwnFile({ actorUserId: userId }, fileId);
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
  }: FolderFavoriteInput): Promise<FavoriteMutationResult> {
    await findOwnFolder({ actorUserId: userId }, folderId);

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
  }: FolderQuickAccessInput): Promise<FavoriteMutationResult> {
    await findOwnFolder({ actorUserId: userId }, folderId);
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
  }: FileAccessInput): Promise<void> {
    const found = await filesRepository.findFileById(fileId);
    // Locked keeps no history, so Recent never names what is inside.
    if (found?.locked) return;
    assertFileAccess({ actorUserId: userId }, found);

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
  }: FolderAccessInput): Promise<void> {
    const found = await filesRepository.findFolderById(folderId);
    if (found?.locked) return;
    if (assertFolderAccess({ actorUserId: userId }, found).isFilesRoot) return;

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
