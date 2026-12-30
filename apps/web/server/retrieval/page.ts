import { getDb, sql } from "@staaash/db/client";
import { filesRepository } from "@/server/files/repository";
import {
  buildFilePathLabel,
  buildFolderMap,
  buildFolderPathLabel,
  fileViewHref,
  folderHref,
} from "@/server/files/path-labels";
import {
  buildListSource,
  getListWindow,
  type ListQuery,
  type ListScope,
} from "@/server/list-window";
import { getStorageMutationStateMap } from "@/server/storage-read-guard";
import type { FileSummary, FolderSummary } from "@/server/files/types";
import type { FavoriteRetrievalItem, RecentRetrievalItem } from "./types";

export async function getRetrievalPage(
  userId: string,
  scope: Exclude<ListScope, "folder" | "trash">,
  query: ListQuery = {},
  selected?: Awaited<ReturnType<typeof getListWindow>>,
) {
  const window = selected ?? (await getListWindow({ userId, scope, query }));
  return hydrateRetrievalPage(
    userId,
    window,
    scope === "added",
    scope === "favorites",
  );
}

/** Home's two lists, the newest 8 items and the newest 6 files, in one read. */
export async function getHomeRecents(userId: string) {
  const { source, order } = buildListSource(userId, "recent", {
    liveOnly: true,
  });
  const { rows } = await sql<{ id: string; kind: "file" | "folder" }>`
    ${source}, live AS MATERIALIZED (
      SELECT id, kind, name, path, recent_at FROM matches
    ), ranked AS (
      SELECT id, kind, row_number() OVER (ORDER BY ${order}) AS place,
        row_number() OVER (PARTITION BY kind ORDER BY ${order}) AS place_in_kind
      FROM live
      -- Sorting by name is slow, so only the dates that can still make a list get it.
      WHERE recent_at >= COALESCE((SELECT recent_at FROM live
          ORDER BY recent_at DESC OFFSET 7 LIMIT 1), '-infinity'::timestamptz)
        OR (kind = 'file' AND recent_at >= COALESCE((SELECT recent_at FROM live
          WHERE kind = 'file' ORDER BY recent_at DESC OFFSET 5 LIMIT 1), '-infinity'::timestamptz))
    ) SELECT id, kind FROM ranked
      WHERE place <= 8 OR (kind = 'file' AND place_in_kind <= 6)
      ORDER BY place`.execute(getDb());
  const page = await hydrateRetrievalPage(userId, {
    items: rows,
    total: rows.length,
  });
  // Something can go to the trash between the two reads.
  const items = page.items.filter((item) => !item.deletedAt);
  return {
    recent: items.slice(0, 8),
    files: items.filter((item) => item.kind === "file").slice(0, 6),
  };
}

export async function hydrateRetrievalPage(
  userId: string,
  window: Awaited<ReturnType<typeof getListWindow>>,
  createdDate = false,
  activePaths = false,
) {
  const fileIds = window.items
    .filter((item) => item.kind === "file")
    .map((item) => item.id);
  const folderIds = window.items
    .filter((item) => item.kind === "folder")
    .map((item) => item.id);
  const repo = filesRepository;
  const db = getDb();
  const [
    filesRoot,
    files,
    favoriteFiles,
    favoriteFolders,
    recentFiles,
    recentFolders,
    fileStates,
    folderStates,
  ] = await Promise.all([
    repo.findFilesRoot(userId),
    repo.listFilesByIds(userId, fileIds, {
      includeDeleted: true,
      includeMissing: true,
    }),
    db
      .selectFrom("FavoriteFile")
      .selectAll()
      .where("userId", "=", userId)
      .where("fileId", "in", fileIds)
      .execute(),
    db
      .selectFrom("FavoriteFolder")
      .selectAll()
      .where("userId", "=", userId)
      .where("folderId", "in", folderIds)
      .execute(),
    db
      .selectFrom("RecentFile")
      .selectAll()
      .where("userId", "=", userId)
      .where("fileId", "in", fileIds)
      .execute(),
    db
      .selectFrom("RecentFolder")
      .selectAll()
      .where("userId", "=", userId)
      .where("folderId", "in", folderIds)
      .execute(),
    getStorageMutationStateMap("file", fileIds),
    getStorageMutationStateMap("folder", folderIds),
  ]);
  if (!filesRoot) throw new Error("The Files folder is missing.");
  const folders = await repo.listFolderAncestors(userId, [
    ...folderIds,
    ...files.flatMap((file) => (file.folderId ? [file.folderId] : [])),
  ]);
  const folderMap = buildFolderMap(
    activePaths ? folders.filter((folder) => !folder.deletedAt) : folders,
  );
  const fileMap = new Map(files.map((file) => [file.id, file]));
  const favorites = new Map([
    ...favoriteFiles.map(
      (f) =>
        [
          f.fileId,
          {
            createdAt: f.createdAt,
            quickAccessPinnedAt: f.quickAccessPinnedAt,
          },
        ] as const,
    ),
    ...favoriteFolders.map(
      (f) =>
        [
          f.folderId,
          {
            createdAt: f.createdAt,
            quickAccessPinnedAt: f.quickAccessPinnedAt,
          },
        ] as const,
    ),
  ]);
  const recents = new Map([
    ...recentFiles.map(
      (r) =>
        [
          r.fileId,
          { lastInteractedAt: r.lastInteractedAt, lastAction: r.lastAction },
        ] as const,
    ),
    ...recentFolders.map(
      (r) =>
        [
          r.folderId,
          { lastInteractedAt: r.lastInteractedAt, lastAction: r.lastAction },
        ] as const,
    ),
  ]);
  const items = window.items.flatMap(
    (ref): (FavoriteRetrievalItem & RecentRetrievalItem)[] => {
      const item =
        ref.kind === "folder" ? folderMap.get(ref.id) : fileMap.get(ref.id);
      if (!item) return [];
      const base = retrievalBase(
        item,
        favorites.get(item.id),
        recents.get(item.id),
        createdDate,
      );
      if ("folderId" in item) {
        const contentMissing = item.storageStatus === "missing";
        const folder = item.folderId ? folderMap.get(item.folderId) : filesRoot;
        return [
          {
            ...base,
            kind: "file",
            folderId: item.folderId,
            mimeType: item.mimeType,
            sizeBytes: item.sizeBytes,
            storageRevision: item.storageRevision ?? 0,
            contentMissing,
            contentDamaged: item.storageDamagedAt !== null,
            // Nothing to open, so it leads to the folder to upload it to.
            href:
              contentMissing && folder
                ? `${folderHref(folder)}?show=${item.id}`
                : item.viewerKind
                  ? fileViewHref(item)
                  : `/api/files/files/${item.id}/download`,
            pathLabel: buildFilePathLabel({ file: item, folderMap, filesRoot }),
            storageMutation: fileStates.get(item.id),
          },
        ];
      }
      return [
        {
          ...base,
          kind: "folder",
          parentId: item.parentId,
          color: item.color,
          href: folderHref(item),
          pathLabel: buildFolderPathLabel({
            folder: item,
            folderMap,
            filesRoot,
          }),
          storageMutation: folderStates.get(item.id),
        },
      ];
    },
  );
  return { items, total: window.total };
}

/** A list of any length, read 1,000 rows at a time. */
export async function hydrateAll(
  userId: string,
  refs: Awaited<ReturnType<typeof getListWindow>>["items"],
  createdDate = false,
  activePaths = false,
) {
  const items: Awaited<ReturnType<typeof hydrateRetrievalPage>>["items"] = [];
  for (let offset = 0; offset < refs.length; offset += 1000) {
    const page = await hydrateRetrievalPage(
      userId,
      { items: refs.slice(offset, offset + 1000), total: refs.length },
      createdDate,
      activePaths,
    );
    items.push(...page.items);
  }
  return items;
}

export async function getPinnedFavorites(userId: string) {
  const window = await getListWindow({
    userId,
    scope: "favorites",
    query: { pinnedOnly: true },
    all: true,
  });
  return hydrateAll(userId, window.items);
}

export async function getRetrievalSelection(
  userId: string,
  scope: "favorites" | "recent" | "added",
  query: ListQuery,
) {
  const refs = await getListWindow({
    userId,
    scope,
    query: { ...query, offset: 0 },
    all: true,
  });
  const items = await hydrateAll(
    userId,
    refs.items,
    scope === "added",
    scope === "favorites",
  );
  return { items, total: items.length };
}

function retrievalBase(
  item: FileSummary | FolderSummary,
  favorite: { createdAt: Date; quickAccessPinnedAt: Date | null } | undefined,
  recent:
    | { lastInteractedAt: Date; lastAction: RecentRetrievalItem["lastAction"] }
    | undefined,
  createdDate: boolean,
) {
  const favoriteDates = favorite ?? {
    createdAt: item.createdAt,
    quickAccessPinnedAt: null,
  };
  const recentDates = recent ?? {
    lastInteractedAt: item.createdAt,
    lastAction: null,
  };
  return {
    id: item.id,
    name: item.name,
    deletedAt: item.deletedAt,
    modifiedAt: createdDate ? item.createdAt : item.modifiedAt,
    isFavorite: Boolean(favorite),
    favoritedAt: favoriteDates.createdAt,
    quickAccessPinnedAt: favoriteDates.quickAccessPinnedAt,
    ...recentDates,
  };
}
