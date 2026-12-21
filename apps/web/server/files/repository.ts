import { Prisma, getPrisma } from "@staaash/db/client";
import { resolveViewerKind } from "@staaash/config/media-types";
import {
  readFolderAncestorIds,
  readFolderSubtreeIds,
} from "@staaash/db/folder-tree";
import { assertStorageFilesystemSupported } from "@staaash/db/storage-mutation-executor";

import type { FolderSummary, StoredFile } from "@/server/files/types";
import { getStorageRoot } from "@/server/storage";

export const findArchiveSelectionItems = async (ids: string[]) => {
  const client = getPrisma();
  const select = { id: true, ownerUserId: true, deletedAt: true } as const;
  const [files, folders] = await Promise.all([
    client.file.findMany({
      where: { id: { in: ids }, storageStatus: "available" },
      select: {
        ...select,
        sizeBytes: true,
        folder: { select: { locked: true } },
      },
    }),
    client.folder.findMany({
      where: { id: { in: ids } },
      select: { ...select, locked: true, isLockedRoot: true },
    }),
  ]);
  return {
    files: files.map(({ folder, ...file }) => ({
      ...file,
      locked: folder?.locked ?? false,
    })),
    folders,
  };
};

const folderSelect = {
  id: true,
  ownerUserId: true,
  owner: {
    select: {
      storageId: true,
    },
  },
  parentId: true,
  name: true,
  isFilesRoot: true,
  isLockedRoot: true,
  locked: true,
  trashEntry: { select: { locked: true } },
  color: true,
  icon: true,
  deletedAt: true,
  storageRevision: true,
  trashEntryId: true,
  createdAt: true,
  modifiedAt: true,
} satisfies Prisma.FolderSelect;

const fileSelect = {
  id: true,
  ownerUserId: true,
  owner: {
    select: {
      storageId: true,
    },
  },
  folderId: true,
  folder: { select: { locked: true } },
  trashEntry: { select: { locked: true } },
  originalName: true,
  storageKey: true,
  storageStatus: true,
  storageCheckedAt: true,
  storageMissingAt: true,
  mimeType: true,
  sizeBytes: true,
  contentChecksum: true,
  clientModifiedAt: true,
  deletedAt: true,
  storageRevision: true,
  trashEntryId: true,
  createdAt: true,
  updatedAt: true,
  modifiedAt: true,
} satisfies Prisma.FileSelect;

type FolderRecord = Prisma.FolderGetPayload<{
  select: typeof folderSelect;
}>;

type FileRecord = Prisma.FileGetPayload<{
  select: typeof fileSelect;
}>;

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

type CreateFolderParams = {
  ownerUserId: string;
  parentId: string | null;
  name: string;
  isFilesRoot?: boolean;
};

type CreateFileParams = {
  id?: string;
  ownerUserId: string;
  folderId: string | null;
  name: string;
  storageKey: string;
  mimeType: string;
  sizeBytes: number;
  contentChecksum: string | null;
};

type UpdateFolderParams = {
  id: string;
  name?: string;
  parentId?: string | null;
  deletedAt?: Date | null;
  color?: string | null;
  icon?: string | null;
};

type UpdateFileParams = {
  id: string;
  name?: string;
  folderId?: string | null;
  storageKey?: string;
  mimeType?: string;
  sizeBytes?: number;
  contentChecksum?: string | null;
  deletedAt?: Date | null;
  storageStatus?: "available" | "missing";
  storageCheckedAt?: Date | null;
  storageMissingAt?: Date | null;
};

type UpdateFoldersParams = {
  ids: string[];
  deletedAt: Date | null;
};

type UpdateFilesParams = {
  ids: string[];
  deletedAt: Date | null;
};

type FolderDelegate = {
  count(args: { where: Prisma.FolderWhereInput }): Promise<number>;
  findFirst(args: Prisma.FolderFindFirstArgs): Promise<FolderRecord | null>;
  findUnique(args: Prisma.FolderFindUniqueArgs): Promise<FolderRecord | null>;
  findMany(args: Prisma.FolderFindManyArgs): Promise<FolderRecord[]>;
  create(args: Prisma.FolderCreateArgs): Promise<FolderRecord>;
  update(args: Prisma.FolderUpdateArgs): Promise<FolderRecord>;
  updateMany(args: Prisma.FolderUpdateManyArgs): Promise<unknown>;
  deleteMany(args: Prisma.FolderDeleteManyArgs): Promise<unknown>;
};

type FileDelegate = {
  count(args: { where: Prisma.FileWhereInput }): Promise<number>;
  findUnique(args: Prisma.FileFindUniqueArgs): Promise<FileRecord | null>;
  findFirst(args: Prisma.FileFindFirstArgs): Promise<FileRecord | null>;
  findMany(args: Prisma.FileFindManyArgs): Promise<FileRecord[]>;
  create(args: Prisma.FileCreateArgs): Promise<FileRecord>;
  update(args: Prisma.FileUpdateArgs): Promise<FileRecord>;
  updateMany(args: Prisma.FileUpdateManyArgs): Promise<unknown>;
  delete(args: Prisma.FileDeleteArgs): Promise<unknown>;
  deleteMany(args: Prisma.FileDeleteManyArgs): Promise<unknown>;
};

type DeleteManyResult = {
  count: number;
};

export type FilesTransactionClient = {
  folder: FolderDelegate;
  file: FileDelegate;
};

type FilesPrismaClient = FilesTransactionClient & {
  $queryRaw: Prisma.TransactionClient["$queryRaw"];
  $transaction<T>(fn: (tx: FilesTransactionClient) => Promise<T>): Promise<T>;
};

const toFolderSummary = (
  folder: Pick<
    FolderRecord,
    | "id"
    | "ownerUserId"
    | "owner"
    | "parentId"
    | "name"
    | "isFilesRoot"
    | "isLockedRoot"
    | "locked"
    | "trashEntry"
    | "color"
    | "icon"
    | "deletedAt"
    | "storageRevision"
    | "trashEntryId"
    | "createdAt"
    | "modifiedAt"
  >,
): FolderSummary => ({
  id: folder.id,
  ownerUserId: folder.ownerUserId,
  ownerStorageId: folder.owner.storageId,
  parentId: folder.parentId,
  name: folder.name,
  isFilesRoot: folder.isFilesRoot,
  isLockedRoot: folder.isLockedRoot,
  // Trashed from Locked counts too, even once the folder it was in is gone.
  locked: folder.locked || (folder.trashEntry?.locked ?? false),
  color: folder.color,
  icon: folder.icon,
  deletedAt: folder.deletedAt,
  storageRevision: folder.storageRevision,
  trashEntryId: folder.trashEntryId,
  createdAt: folder.createdAt,
  updatedAt: folder.modifiedAt,
  modifiedAt: folder.modifiedAt,
});

const toStoredFile = (file: FileRecord): StoredFile => ({
  id: file.id,
  ownerUserId: file.ownerUserId,
  ownerStorageId: file.owner.storageId,
  folderId: file.folderId,
  name: file.originalName,
  storageKey: file.storageKey,
  storageStatus: file.storageStatus,
  storageCheckedAt: file.storageCheckedAt,
  storageMissingAt: file.storageMissingAt,
  mimeType: file.mimeType,
  sizeBytes: Number(file.sizeBytes),
  contentChecksum: file.contentChecksum,
  clientModifiedAt: file.clientModifiedAt,
  viewerKind: resolveViewerKind(file.mimeType, file.originalName),
  locked: (file.folder?.locked ?? false) || (file.trashEntry?.locked ?? false),
  deletedAt: file.deletedAt,
  storageRevision: file.storageRevision,
  trashEntryId: file.trashEntryId,
  createdAt: file.createdAt,
  updatedAt: file.updatedAt,
  modifiedAt: file.modifiedAt,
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

const findCanonicalRoot = async (
  client: FilesTransactionClient,
  ownerUserId: string,
) => {
  const folder = await client.folder.findFirst({
    where: {
      ownerUserId,
      isFilesRoot: true,
    },
    orderBy: {
      createdAt: "asc",
    },
    select: folderSelect,
  });

  return folder ? toFolderSummary(folder) : null;
};

const listLegacyRoots = (client: FilesTransactionClient, ownerUserId: string) =>
  client.folder.findMany({
    where: {
      ownerUserId,
      isFilesRoot: true,
    },
    orderBy: {
      createdAt: "asc",
    },
    select: folderSelect,
  });

const createCanonicalRoot = async (
  client: FilesTransactionClient,
  ownerUserId: string,
) => {
  const folder = await client.folder.create({
    data: {
      ownerUserId,
      parentId: null,
      name: "Files",
      isFilesRoot: true,
    },
    select: folderSelect,
  });

  return toFolderSummary(folder);
};

export type FilesRepository = {
  findActiveNameConflict(input: {
    ownerUserId: string;
    parentId: string;
    name: string;
    excludeFolderId?: string;
    excludeFileId?: string;
  }): Promise<
    | { kind: "folder"; item: FolderSummary }
    | { kind: "file"; item: StoredFile }
    | null
  >;
  ensureFilesRoot(ownerUserId: string): Promise<FolderSummary>;
  findFilesRoot?(ownerUserId: string): Promise<FolderSummary | null>;
  findLockedRoot?(ownerUserId: string): Promise<FolderSummary | null>;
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
  createFolder(params: CreateFolderParams): Promise<FolderSummary>;
  createFile(
    params: CreateFileParams,
    transaction?: FilesTransactionClient,
  ): Promise<StoredFile>;
  updateFolder(params: UpdateFolderParams): Promise<FolderSummary>;
  updateFile(
    params: UpdateFileParams,
    transaction?: FilesTransactionClient,
  ): Promise<StoredFile>;
  updateFolders(params: UpdateFoldersParams): Promise<void>;
  updateFiles(params: UpdateFilesParams): Promise<void>;
  markFileStorageMissing(fileId: string, checkedAt?: Date): Promise<void>;
  deleteFile(fileId: string): Promise<void>;
  deleteFiles(fileIds: string[]): Promise<number>;
  deleteFolders(folderIds: string[]): Promise<number>;
};

// Exported for its unit tests.
// fallow-ignore-next-line unused-export
export const createPrismaFilesRepository = (
  client?: FilesPrismaClient,
  // A disk that ignores case cannot hold names that differ only in case.
  namesIgnoreCase = async () =>
    (await assertStorageFilesystemSupported(getStorageRoot())).ignoresCase,
): FilesRepository => {
  const getClient = () =>
    client ?? (getPrisma() as unknown as FilesPrismaClient);

  const findFoldersByIds = async (
    ownerUserId: string,
    ids: { id: string }[],
  ) => {
    const folders = await getClient().folder.findMany({
      where: { ownerUserId, id: { in: ids.map(({ id }) => id) } },
      orderBy: [
        { isFilesRoot: "desc" },
        { parentId: "asc" },
        { name: "asc" },
        { createdAt: "asc" },
      ],
      select: folderSelect,
    });
    return folders.map(toFolderSummary);
  };

  return {
    async findActiveNameConflict({
      ownerUserId,
      parentId,
      name,
      excludeFolderId,
      excludeFileId,
    }) {
      const client = getClient();
      // Prisma matches insensitive equality with ILIKE, so escape its wildcards.
      const match = (await namesIgnoreCase())
        ? {
            equals: name.replace(/[\\%_]/g, "\\$&"),
            mode: "insensitive" as const,
          }
        : { equals: name };
      const [folder, file] = await Promise.all([
        client.folder.findFirst({
          where: {
            ownerUserId,
            parentId,
            name: match,
            deletedAt: null,
            ...(excludeFolderId ? { id: { not: excludeFolderId } } : {}),
          },
          orderBy: { createdAt: "asc" },
          select: folderSelect,
        }),
        client.file.findFirst({
          where: {
            ownerUserId,
            folderId: parentId,
            originalName: match,
            deletedAt: null,
            storageStatus: "available",
            ...(excludeFileId ? { id: { not: excludeFileId } } : {}),
          },
          orderBy: { createdAt: "asc" },
          select: fileSelect,
        }),
      ]);
      if (folder) return { kind: "folder", item: toFolderSummary(folder) };
      return file ? { kind: "file", item: toStoredFile(file) } : null;
    },
    async findLockedRoot(ownerUserId) {
      const folder = await getClient().folder.findFirst({
        where: { ownerUserId, isLockedRoot: true },
        select: folderSelect,
      });
      return folder ? toFolderSummary(folder) : null;
    },
    async findFilesRoot(ownerUserId) {
      const roots = sortLegacyRoots(
        await listLegacyRoots(getClient(), ownerUserId),
      );
      if (roots.length > 1) {
        throw new Error("Multiple files roots require storage recovery.");
      }
      return roots[0] ? toFolderSummary(roots[0]) : null;
    },
    async ensureFilesRoot(ownerUserId) {
      const client = getClient();
      const existingRoots = sortLegacyRoots(
        await listLegacyRoots(client, ownerUserId),
      );

      if (existingRoots.length === 1) {
        return toFolderSummary(existingRoots[0]);
      }

      try {
        return await client.$transaction(async (tx) => {
          const legacyRoots = sortLegacyRoots(
            await listLegacyRoots(tx, ownerUserId),
          );

          if (legacyRoots.length === 0) {
            return createCanonicalRoot(tx, ownerUserId);
          }

          if (legacyRoots.length === 1) {
            return toFolderSummary(legacyRoots[0]);
          }

          const [legacyCanonicalRoot, ...duplicateRoots] = legacyRoots;
          const repairedCanonicalRoot = await tx.folder.update({
            where: {
              id: legacyCanonicalRoot.id,
            },
            data: {
              isFilesRoot: true,
              parentId: null,
              deletedAt: null,
            },
            select: folderSelect,
          });

          for (const duplicateRoot of duplicateRoots) {
            await tx.folder.update({
              where: {
                id: duplicateRoot.id,
              },
              data: {
                isFilesRoot: false,
                parentId: repairedCanonicalRoot.id,
              },
              select: folderSelect,
            });
          }

          return toFolderSummary(repairedCanonicalRoot);
        });
      } catch (error) {
        throw error;
      }
    },

    async findFolderById(folderId) {
      const client = getClient();
      const folder = await client.folder.findUnique({
        where: {
          id: folderId,
        },
        select: folderSelect,
      });

      return folder ? toFolderSummary(folder) : null;
    },

    async listFolderAncestors(ownerUserId, folderIds) {
      if (folderIds.length === 0) return [];
      const client = getClient();
      const ids = await readFolderAncestorIds(client, ownerUserId, folderIds);
      return findFoldersByIds(ownerUserId, ids);
    },

    async listFolderSubtree(ownerUserId, folderId, options) {
      const client = getClient();
      const ids = await readFolderSubtreeIds(
        client,
        ownerUserId,
        folderId,
        options,
      );
      return findFoldersByIds(ownerUserId, ids);
    },

    async listFilesInFolders(ownerUserId, folderIds, options = {}) {
      if (folderIds.length === 0) return [];
      const files = await getClient().file.findMany({
        where: {
          ownerUserId,
          folderId: { in: folderIds },
          ...(options.includeDeleted ? {} : { deletedAt: null }),
        },
        orderBy: [
          { folderId: "asc" },
          { originalName: "asc" },
          { createdAt: "asc" },
        ],
        select: fileSelect,
      });
      return files.map(toStoredFile);
    },

    async findFileById(fileId, options = {}) {
      const client = getClient();
      const file = await client.file.findFirst({
        where: {
          id: fileId,
          ...(options.includeMissing ? {} : { storageStatus: "available" }),
        },
        select: fileSelect,
      });

      return file ? toStoredFile(file) : null;
    },

    async countChildren(ownerUserId, folderId) {
      const client = getClient();
      const [folders, files] = await Promise.all([
        client.folder.count({
          where: {
            ownerUserId,
            parentId: folderId,
            deletedAt: null,
            isLockedRoot: false,
          },
        }),
        client.file.count({
          where: {
            ownerUserId,
            folderId,
            deletedAt: null,
            storageStatus: "available",
          },
        }),
      ]);
      return { folders, files };
    },

    async listChildFolders(ownerUserId, parentId, options = {}) {
      const client = getClient();
      const folders = await client.folder.findMany({
        where: {
          ownerUserId,
          parentId,
          ...(options.ids ? { id: { in: options.ids } } : {}),
          ...(options.names ? { name: { in: options.names } } : {}),
          ...(options.includeDeleted ? {} : { deletedAt: null }),
        },
        orderBy: [{ name: "asc" }, { createdAt: "asc" }],
        select: folderSelect,
      });

      return folders.map(toFolderSummary);
    },

    async listChildFiles(ownerUserId, folderId, options = {}) {
      const client = getClient();
      const files = await client.file.findMany({
        where: {
          ownerUserId,
          folderId,
          ...(options.ids ? { id: { in: options.ids } } : {}),
          ...(options.names ? { originalName: { in: options.names } } : {}),
          ...(options.includeMissing ? {} : { storageStatus: "available" }),
          ...(options.includeDeleted ? {} : { deletedAt: null }),
        },
        orderBy: [{ originalName: "asc" }, { createdAt: "asc" }],
        select: fileSelect,
      });

      return files.map(toStoredFile);
    },

    async listFoldersByOwner(ownerUserId, options = {}) {
      const client = getClient();
      const folders = await client.folder.findMany({
        where: {
          ownerUserId,
          ...(options.includeDeleted ? {} : { deletedAt: null }),
        },
        orderBy: [
          { isFilesRoot: "desc" },
          { parentId: "asc" },
          { name: "asc" },
          { createdAt: "asc" },
        ],
        select: folderSelect,
      });

      return folders.map(toFolderSummary);
    },

    async listFilesByOwner(ownerUserId, options = {}) {
      const client = getClient();
      const files = await client.file.findMany({
        where: {
          ownerUserId,
          ...(options.includeDeleted ? {} : { deletedAt: null }),
        },
        orderBy: [
          { folderId: "asc" },
          { originalName: "asc" },
          { createdAt: "asc" },
        ],
        select: fileSelect,
      });

      return files.map(toStoredFile);
    },

    async listFilesByIds(ownerUserId, fileIds, options = {}) {
      if (fileIds.length === 0) return [];
      const files = await getClient().file.findMany({
        where: {
          ownerUserId,
          id: { in: fileIds },
          ...(options.includeDeleted ? {} : { deletedAt: null }),
          ...(options.includeMissing ? {} : { storageStatus: "available" }),
        },
        select: fileSelect,
      });
      return files.map(toStoredFile);
    },

    async createFolder(params) {
      const client = getClient();
      const folder = await client.folder.create({
        data: {
          ownerUserId: params.ownerUserId,
          parentId: params.parentId,
          name: params.name,
          isFilesRoot: params.isFilesRoot ?? false,
        },
        select: folderSelect,
      });

      return toFolderSummary(folder);
    },

    async createFile(params, transaction) {
      const client = transaction ?? getClient();
      const file = await client.file.create({
        data: {
          id: params.id,
          ownerUserId: params.ownerUserId,
          folderId: params.folderId,
          originalName: params.name,
          storageKey: params.storageKey,
          mimeType: params.mimeType,
          sizeBytes: BigInt(params.sizeBytes),
          contentChecksum: params.contentChecksum,
          storageStatus: "available",
          storageCheckedAt: new Date(),
          storageMissingAt: null,
        },
        select: fileSelect,
      });

      return toStoredFile(file);
    },

    async updateFolder(params) {
      const client = getClient();
      const data: Prisma.FolderUncheckedUpdateInput = {};

      if ("name" in params) {
        data.name = params.name;
      }

      if ("parentId" in params) {
        data.parentId = params.parentId;
      }

      if ("deletedAt" in params) {
        data.deletedAt = params.deletedAt;
      }

      if ("color" in params) data.color = params.color;
      if ("icon" in params) data.icon = params.icon;

      const folder = await client.folder.update({
        where: {
          id: params.id,
        },
        data,
        select: folderSelect,
      });

      return toFolderSummary(folder);
    },

    // One optional branch per editable field.
    // fallow-ignore-next-line complexity
    async updateFile(params, transaction) {
      const client = transaction ?? getClient();
      const data: Prisma.FileUncheckedUpdateInput = {};

      if ("name" in params) {
        data.originalName = params.name;
      }

      if ("folderId" in params) {
        data.folderId = params.folderId;
      }

      if ("storageKey" in params) {
        data.storageKey = params.storageKey;
      }

      if ("mimeType" in params) {
        data.mimeType = params.mimeType;
      }

      if ("sizeBytes" in params && params.sizeBytes !== undefined) {
        data.sizeBytes = BigInt(params.sizeBytes);
      }

      if ("contentChecksum" in params) {
        data.contentChecksum = params.contentChecksum;
      }

      if ("deletedAt" in params) {
        data.deletedAt = params.deletedAt;
      }

      if ("storageStatus" in params) {
        data.storageStatus = params.storageStatus;
      }

      if ("storageCheckedAt" in params) {
        data.storageCheckedAt = params.storageCheckedAt;
      }

      if ("storageMissingAt" in params) {
        data.storageMissingAt = params.storageMissingAt;
      }

      const file = await client.file.update({
        where: {
          id: params.id,
        },
        data,
        select: fileSelect,
      });

      return toStoredFile(file);
    },

    async updateFolders(params) {
      if (params.ids.length === 0) {
        return;
      }

      const client = getClient();

      await client.folder.updateMany({
        where: {
          id: {
            in: params.ids,
          },
        },
        data: {
          deletedAt: params.deletedAt,
        },
      });
    },

    async updateFiles(params) {
      if (params.ids.length === 0) {
        return;
      }

      const client = getClient();

      await client.file.updateMany({
        where: {
          id: {
            in: params.ids,
          },
        },
        data: {
          deletedAt: params.deletedAt,
        },
      });
    },

    async markFileStorageMissing(fileId, checkedAt = new Date()) {
      const client = getClient();

      await client.file.updateMany({
        where: {
          id: fileId,
        },
        data: {
          storageStatus: "missing",
          storageCheckedAt: checkedAt,
          storageMissingAt: checkedAt,
        },
      });
    },

    async deleteFile(fileId) {
      const client = getClient();

      await client.file.delete({
        where: {
          id: fileId,
        },
      });
    },

    async deleteFiles(fileIds) {
      if (fileIds.length === 0) {
        return 0;
      }

      const client = getClient();
      const result = (await client.file.deleteMany({
        where: {
          id: {
            in: fileIds,
          },
        },
      })) as DeleteManyResult;

      return result.count;
    },

    async deleteFolders(folderIds) {
      if (folderIds.length === 0) {
        return 0;
      }

      const client = getClient();
      const result = (await client.folder.deleteMany({
        where: {
          id: {
            in: folderIds,
          },
        },
      })) as DeleteManyResult;

      return result.count;
    },
  };
};

export const prismaFilesRepository = createPrismaFilesRepository();
