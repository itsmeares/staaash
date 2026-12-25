import type { FavoriteRetrievalItem } from "@/server/retrieval/types";

import {
  compareListItems,
  compareWorkspaceStrings,
  sortWorkspaceItems,
  type WorkspaceSortDirection,
  toWorkspaceListFields,
  type WorkspaceListFields,
} from "../workspace-item-helpers";

export type FavoriteClientItem = WorkspaceListFields & {
  favoritedAt: string;
  quickAccessPinnedAt: string | null;
};

export type FavoriteSortKey = "favoritedAt" | "name" | "path" | "size";

export function toFavoriteClientItem(
  item: FavoriteRetrievalItem,
): FavoriteClientItem {
  return {
    ...toWorkspaceListFields(item),
    favoritedAt: item.favoritedAt.toISOString(),
    quickAccessPinnedAt: item.quickAccessPinnedAt?.toISOString() ?? null,
  };
}

export function sortFavoriteItems(
  items: FavoriteClientItem[],
  sortKey: FavoriteSortKey,
  sortDirection: WorkspaceSortDirection,
): FavoriteClientItem[] {
  return sortWorkspaceItems(
    items,
    sortDirection,
    compareListItems(sortKey, (item: FavoriteClientItem) => item.favoritedAt),
    { includeKindTieBreak: true },
  );
}

/** Pinned favorites, most recently pinned first: Home and the sidebar. */
export function pinnedFavorites<
  T extends {
    id: string;
    name: string;
    quickAccessPinnedAt: Date | string | null;
  },
>(items: T[]): T[] {
  const pinnedAt = (item: T) =>
    new Date(item.quickAccessPinnedAt ?? 0).getTime();
  return items
    .filter((item) => item.quickAccessPinnedAt != null)
    .sort(
      (left, right) =>
        pinnedAt(right) - pinnedAt(left) ||
        compareWorkspaceStrings(left.name, right.name) ||
        left.id.localeCompare(right.id),
    );
}
