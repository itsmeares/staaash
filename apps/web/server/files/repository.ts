import {
  type Database,
  type Db,
  getDb,
  type InferResult,
  type Insertable,
  sql,
  type Updateable,
} from "@staaash/db/client";
import { resolveViewerKind } from "@staaash/config/media-types";
import {
  readFolderAncestorIds,
  readFolderSubtreeIds,
} from "@staaash/db/folder-tree";
import { assertStorageFilesystemSupported } from "@staaash/db/storage-mutation-executor";

import type { FolderSummary, StoredFile } from "@/server/files/types";
import { getStorageRoot } from "@/server/storage";

export const findArchiveSelectionItems = async (ids: string[]) => {
  const [files, folders] = await Promise.all([
    getDb()
      .selectFrom("File")
      .leftJoin("Folder", "Folder.id", "File.folderId")
      .select([
        "File.id",
        "File.ownerUserId",
        "File.deletedAt",
        "File.sizeBytes",
        "Folder.locked",
      ])
      .where("File.id", "in", ids)
      .where("File.storageStatus", "=", "available")
      .execute(),
    getDb()
      .selectFrom("Folder")
      .select(["id", "ownerUserId", "deletedAt", "locked", "isLockedRoot"])
      .where("id", "in", ids)
      .execute(),
  ]);
  return {
    files: files.map((file) => ({ ...file, locked: file.locked ?? false })),
    folders,
  };
};

const selectFolders = (db: Db) =>
  db
    .selectFrom("Folder")
    .innerJoin("User as owner", "owner.id", "Folder.ownerUserId")
    .leftJoin("TrashEntry as trash", "trash.id", "Folder.trashEntryId")
    .select([
      "Folder.id",
      "Folder.ownerUserId",
      "owner.storageId as ownerStorageId",
      "Folder.parentId",
      "Folder.name",
      "Folder.isFilesRoot",
      "Folder.isLockedRoot",
      "Folder.locked",
      "trash.locked as trashedFromLocked",
      "Folder.color",
      "Folder.icon",
      "Folder.deletedAt",
      "Folder.storageRevision",
      "Folder.trashEntryId",
      "Folder.createdAt",
      "Folder.modifiedAt",
    ]);

const selectFiles = (db: Db) =>
  db
    .selectFrom("File")
    .innerJoin("User as owner", "owner.id", "File.ownerUserId")
    .leftJoin("Folder as parent", "parent.id", "File.folderId")
    .leftJoin("TrashEntry as trash", "trash.id", "File.trashEntryId")
    .select([
      "File.id",
      "File.ownerUserId",
      "owner.storageId as ownerStorageId",
      "File.folderId",
      "parent.locked as inLocked",
      "trash.locked as trashedFromLocked",
      "File.originalName",
      "File.storageKey",
      "File.storageStatus",
      "File.storageCheckedAt",
      "File.storageMissingAt",
      "File.mimeType",
      "File.sizeBytes",
      "File.contentChecksum",
      "File.clientModifiedAt",
      "File.deletedAt",
      "File.storageRevision",
      "File.trashEntryId",
      "File.createdAt",
      "File.updatedAt",
      "File.modifiedAt",
    ]);

type FolderRecord = InferResult<ReturnType<typeof selectFolders>>[number];
type FileRecord = InferResult<ReturnType<typeof selectFiles>>[number];

type ListFoldersOptions = {
  includeDeleted?: boolean;
  ids?: string[];
  names?: string[];
};

type ListFilesOptions = {
  includeDeleted?: boolean;
  includeMissing?: boolean;
  ids?: string[];
  names?: string[];
};

type FindFileOptions = {
  includeMissing?: boolean;
};

type UpdateFolderParams = {
  id: string;
  name?: string;
  parentId?: string | null;
  deletedAt?: Date | null;
  color?: string | null;
  icon?: string | null;
};

const toFolderSummary = ({
  trashedFromLocked,
  ...folder
}: FolderRecord): FolderSummary => ({
  ...folder,
  // Trashed from Locked counts too, even once the folder it was in is gone.
  locked: folder.locked || (trashedFromLocked ?? false),
  updatedAt: folder.modifiedAt,
});

const toStoredFile = ({
  inLocked,
  trashedFromLocked,
  originalName,
  sizeBytes,
  ...file
}: FileRecord): StoredFile => ({
  ...file,
  name: originalName,
  sizeBytes: Number(sizeBytes),
  viewerKind: resolveViewerKind(file.mimeType, originalName),
  locked: (inLocked ?? false) || (trashedFromLocked ?? false),
});

const sortLegacyRoots = (folders: FolderRecord[]) =>
  [...folders].sort((left, right) => {
    const leftDeletedRank = left.deletedAt ? 1 : 0;
    const rightDeletedRank = right.deletedAt ? 1 : 0;

    return (
      leftDeletedRank - rightDeletedRank ||
      left.createdAt.getTime() - right.createdAt.getTime() ||
      left.id.localeCompare(right.id)
    );
  });

const listLegacyRoots = (db: Db, ownerUserId: string) =>
  selectFolders(db)
    .where("Folder.ownerUserId", "=", ownerUserId)
    .where("Folder.isFilesRoot", "=", true)
    .orderBy("Folder.createdAt")
    .execute();

const readFolder = async (db: Db, id: string) =>
  toFolderSummary(
    await selectFolders(db)
      .where("Folder.id", "=", id)
      .executeTakeFirstOrThrow(),
  );

const insertFolder = async (db: Db, values: Insertable<Database["Folder"]>) => {
  const { id } = await db
    .insertInto("Folder")
    .values(values)
    .returning("id")
    .executeTakeFirstOrThrow();
  return readFolder(db, id);
};

const updateFolderRow = async (
  db: Db,
  id: string,
  data: Updateable<Database["Folder"]>,
) => {
  // PostgreSQL refuses an update that sets nothing.
  if (Object.keys(data).length > 0)
    await db.updateTable("Folder").set(data).where("id", "=", id).execute();
  return readFolder(db, id);
};

type NameConflict =
  | { kind: "folder"; item: FolderSummary }
  | { kind: "file"; item: StoredFile };

export type FilesRepository = {
  findActiveNameConflict(input: {
    ownerUserId: string;
    parentId: string;
    name: string;
    excludeFolderId?: string;
    excludeFileId?: string;
  }): Promise<NameConflict | null>;
  /** What holds each of these names in the folder, by the name asked for. */
  findActiveNameConflicts(input: {
    ownerUserId: string;
    parentId: string;
    names: string[];
    excludeFolderId?: string;
    excludeFileId?: string;
  }): Promise<Map<string, NameConflict>>;
  ensureFilesRoot(ownerUserId: string): Promise<FolderSummary>;
  findFilesRoot(ownerUserId: string): Promise<FolderSummary | null>;
  findLockedRoot(ownerUserId: string): Promise<FolderSummary | null>;
  findFolderById(folderId: string): Promise<FolderSummary | null>;
  listFolderAncestors(
    ownerUserId: string,
    folderIds: string[],
  ): Promise<FolderSummary[]>;
  listFolderSubtree(
    ownerUserId: string,
    folderId: string,
    options?: Pick<ListFoldersOptions, "includeDeleted">,
  ): Promise<FolderSummary[]>;
  listFilesInFolders(
    ownerUserId: string,
    folderIds: string[],
    options?: Pick<ListFilesOptions, "includeDeleted">,
  ): Promise<StoredFile[]>;
  findFileById(
    fileId: string,
    options?: FindFileOptions,
  ): Promise<StoredFile | null>;
  countChildren(
    ownerUserId: string,
    folderId: string,
  ): Promise<{ folders: number; files: number }>;
  listChildFolders(
    ownerUserId: string,
    parentId: string,
    options?: ListFoldersOptions,
  ): Promise<FolderSummary[]>;
  listChildFiles(
    ownerUserId: string,
    folderId: string | null,
    options?: ListFilesOptions,
  ): Promise<StoredFile[]>;
  listFoldersByOwner(
    ownerUserId: string,
    options?: ListFoldersOptions,
  ): Promise<FolderSummary[]>;
  listFilesByOwner(
    ownerUserId: string,
    options?: ListFilesOptions,
  ): Promise<StoredFile[]>;
  listFilesByIds(
    ownerUserId: string,
    fileIds: string[],
    options?: ListFilesOptions,
  ): Promise<StoredFile[]>;
  updateFolder(params: UpdateFolderParams): Promise<FolderSummary>;
  /** False when the file is no longer at this revision. */
  markFileStorageMissing(
    fileId: string,
    storageRevision: number,
  ): Promise<boolean>;
};

const inTreeOrder = (folders: ReturnType<typeof selectFolders>) =>
  folders
    .orderBy("Folder.isFilesRoot", "desc")
    .orderBy("Folder.parentId")
    .orderBy("Folder.name")
    .orderBy("Folder.createdAt");

const inFolderOrder = (files: ReturnType<typeof selectFiles>) =>
  files
    .orderBy("File.folderId")
    .orderBy("File.originalName")
    .orderBy("File.createdAt");

// Exported for its tests.
// fallow-ignore-next-line unused-export
export const createFilesRepository = (
  // A disk that ignores case cannot hold names that differ only in case.
  namesIgnoreCase = async () =>
    (await assertStorageFilesystemSupported(getStorageRoot())).ignoresCase,
): FilesRepository => {
  const findFoldersByIds = async (
    ownerUserId: string,
    ids: { id: string }[],
  ) => {
    const folders = await inTreeOrder(selectFolders(getDb()))
      .where("Folder.ownerUserId", "=", ownerUserId)
      .where(
        "Folder.id",
        "in",
        ids.map(({ id }) => id),
      )
      .execute();
    return folders.map(toFolderSummary);
  };

  return {
    async findActiveNameConflict({ name, ...input }) {
      const found = await this.findActiveNameConflicts({
        ...input,
        names: [name],
      });
      return found.get(name) ?? null;
    },
    async findActiveNameConflicts({
      ownerUserId,
      parentId,
      names,
      excludeFolderId,
      excludeFileId,
    }) {
      const ignoresCase = await namesIgnoreCase();
      const asked = sql<{ name: string }>`unnest(${names}::text[])`.as<"asked">(
        sql`asked(name)`,
      );
      const isNamed = (column: "Folder.name" | "File.originalName") =>
        ignoresCase
          ? sql<boolean>`lower(upper(${sql.ref(column)})) = lower(upper(asked.name))`
          : sql<boolean>`${sql.ref(column)} = asked.name`;
      let folders = selectFolders(getDb())
        .innerJoin(asked, (join) => join.on(isNamed("Folder.name")))
        .select("asked.name as askedName")
        .where("Folder.ownerUserId", "=", ownerUserId)
        .where("Folder.parentId", "=", parentId)
        .where("Folder.deletedAt", "is", null);
      if (excludeFolderId)
        folders = folders.where("Folder.id", "!=", excludeFolderId);
      let files = selectFiles(getDb())
        .innerJoin(asked, (join) => join.on(isNamed("File.originalName")))
        .select("asked.name as askedName")
        .where("File.ownerUserId", "=", ownerUserId)
        .where("File.folderId", "=", parentId)
        .where("File.deletedAt", "is", null);
      if (excludeFileId) files = files.where("File.id", "!=", excludeFileId);
      const [folderRows, fileRows] = await Promise.all([
        folders.orderBy("Folder.createdAt").execute(),
        files.orderBy("File.createdAt").execute(),
      ]);
      // A folder comes before a file, and the oldest of each before the rest.
      const found = new Map<string, NameConflict>();
      for (const { askedName, ...folder } of folderRows) {
        if (!found.has(askedName))
          found.set(askedName, {
            kind: "folder",
            item: toFolderSummary(folder),
          });
      }
      for (const { askedName, ...file } of fileRows) {
        if (!found.has(askedName))
          found.set(askedName, { kind: "file", item: toStoredFile(file) });
      }
      return found;
    },
    async findLockedRoot(ownerUserId) {
      const folder = await selectFolders(getDb())
        .where("Folder.ownerUserId", "=", ownerUserId)
        .where("Folder.isLockedRoot", "=", true)
        .executeTakeFirst();
      return folder ? toFolderSummary(folder) : null;
    },
    async findFilesRoot(ownerUserId) {
      const roots = sortLegacyRoots(
        await listLegacyRoots(getDb(), ownerUserId),
      );
      if (roots.length > 1) {
        throw new Error("Multiple files roots require storage recovery.");
      }
      return roots[0] ? toFolderSummary(roots[0]) : null;
    },
    async ensureFilesRoot(ownerUserId) {
      const existingRoots = await listLegacyRoots(getDb(), ownerUserId);
      if (existingRoots.length === 1) return toFolderSummary(existingRoots[0]!);

      return getDb()
        .transaction()
        .execute(async (tx) => {
          const [root, ...duplicates] = sortLegacyRoots(
            await listLegacyRoots(tx, ownerUserId),
          );
          if (!root)
            return insertFolder(tx, {
              ownerUserId,
              name: "Files",
              isFilesRoot: true,
            });
          if (!duplicates.length) return toFolderSummary(root);

          const repaired = await updateFolderRow(tx, root.id, {
            isFilesRoot: true,
            parentId: null,
            deletedAt: null,
          });
          await tx
            .updateTable("Folder")
            .set({ isFilesRoot: false, parentId: repaired.id })
            .where(
              "id",
              "in",
              duplicates.map(({ id }) => id),
            )
            .execute();
          return repaired;
        });
    },

    async findFolderById(folderId) {
      const folder = await selectFolders(getDb())
        .where("Folder.id", "=", folderId)
        .executeTakeFirst();

      return folder ? toFolderSummary(folder) : null;
    },

    async listFolderAncestors(ownerUserId, folderIds) {
      if (folderIds.length === 0) return [];
      const ids = await readFolderAncestorIds(getDb(), ownerUserId, folderIds);
      return findFoldersByIds(ownerUserId, ids);
    },

    async listFolderSubtree(ownerUserId, folderId, options) {
      const ids = await readFolderSubtreeIds(
        getDb(),
        ownerUserId,
        folderId,
        options,
      );
      return findFoldersByIds(ownerUserId, ids);
    },

    async listFilesInFolders(ownerUserId, folderIds, options = {}) {
      if (folderIds.length === 0) return [];
      let files = selectFiles(getDb())
        .where("File.ownerUserId", "=", ownerUserId)
        .where("File.folderId", "in", folderIds);
      if (!options.includeDeleted)
        files = files.where("File.deletedAt", "is", null);
      return (await inFolderOrder(files).execute()).map(toStoredFile);
    },

    async findFileById(fileId, options = {}) {
      let files = selectFiles(getDb()).where("File.id", "=", fileId);
      if (!options.includeMissing)
        files = files.where("File.storageStatus", "=", "available");
      const file = await files.executeTakeFirst();

      return file ? toStoredFile(file) : null;
    },

    async countChildren(ownerUserId, folderId) {
      const [folders, files] = await Promise.all([
        getDb()
          .selectFrom("Folder")
          .select((eb) => eb.fn.countAll().as("count"))
          .where("ownerUserId", "=", ownerUserId)
          .where("parentId", "=", folderId)
          .where("deletedAt", "is", null)
          .where("isLockedRoot", "=", false)
          .executeTakeFirstOrThrow(),
        getDb()
          .selectFrom("File")
          .select((eb) => eb.fn.countAll().as("count"))
          .where("ownerUserId", "=", ownerUserId)
          .where("folderId", "=", folderId)
          .where("deletedAt", "is", null)
          .executeTakeFirstOrThrow(),
      ]);
      return { folders: Number(folders.count), files: Number(files.count) };
    },

    async listChildFolders(ownerUserId, parentId, options = {}) {
      let folders = selectFolders(getDb())
        .where("Folder.ownerUserId", "=", ownerUserId)
        .where("Folder.parentId", "=", parentId);
      if (options.ids) folders = folders.where("Folder.id", "in", options.ids);
      if (options.names)
        folders = folders.where("Folder.name", "in", options.names);
      if (!options.includeDeleted)
        folders = folders.where("Folder.deletedAt", "is", null);
      const rows = await folders
        .orderBy("Folder.name")
        .orderBy("Folder.createdAt")
        .execute();

      return rows.map(toFolderSummary);
    },

    async listChildFiles(ownerUserId, folderId, options = {}) {
      let files = selectFiles(getDb())
        .where("File.ownerUserId", "=", ownerUserId)
        .where("File.folderId", "=", folderId);
      if (options.ids) files = files.where("File.id", "in", options.ids);
      if (options.names)
        files = files.where("File.originalName", "in", options.names);
      if (!options.includeMissing)
        files = files.where("File.storageStatus", "=", "available");
      if (!options.includeDeleted)
        files = files.where("File.deletedAt", "is", null);
      const rows = await files
        .orderBy("File.originalName")
        .orderBy("File.createdAt")
        .execute();

      return rows.map(toStoredFile);
    },

    async listFoldersByOwner(ownerUserId, options = {}) {
      let folders = selectFolders(getDb()).where(
        "Folder.ownerUserId",
        "=",
        ownerUserId,
      );
      if (!options.includeDeleted)
        folders = folders.where("Folder.deletedAt", "is", null);

      return (await inTreeOrder(folders).execute()).map(toFolderSummary);
    },

    async listFilesByOwner(ownerUserId, options = {}) {
      let files = selectFiles(getDb()).where(
        "File.ownerUserId",
        "=",
        ownerUserId,
      );
      if (!options.includeDeleted)
        files = files.where("File.deletedAt", "is", null);

      return (await inFolderOrder(files).execute()).map(toStoredFile);
    },

    async listFilesByIds(ownerUserId, fileIds, options = {}) {
      if (fileIds.length === 0) return [];
      let files = selectFiles(getDb())
        .where("File.ownerUserId", "=", ownerUserId)
        .where("File.id", "in", fileIds);
      if (!options.includeDeleted)
        files = files.where("File.deletedAt", "is", null);
      if (!options.includeMissing)
        files = files.where("File.storageStatus", "=", "available");
      return (await files.execute()).map(toStoredFile);
    },

    updateFolder: ({ id, ...data }) => updateFolderRow(getDb(), id, data),

    async markFileStorageMissing(fileId, storageRevision) {
      const checkedAt = new Date();
      const { numUpdatedRows } = await getDb()
        .updateTable("File")
        .set({
          storageStatus: "missing",
          storageCheckedAt: checkedAt,
          storageMissingAt: checkedAt,
        })
        .where("id", "=", fileId)
        .where("storageRevision", "=", storageRevision)
        .executeTakeFirst();
      return numUpdatedRows > 0n;
    },
  };
};

export const filesRepository = createFilesRepository();
