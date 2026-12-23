import { useContinuousList } from "@/components/file-list/use-continuous-list";
import { useListFind } from "@/components/file-list/use-list-find";
import { loadFavorites, selectFavorites } from "../list-actions";
import { Download, FolderInput, HeartOff, Pin } from "lucide-react";
import { useMemo, useState } from "react";

import { DashboardPageContextMenu } from "@/src/dashboard-context-menu";
import { PageHeader } from "@/components/page-header";
import { useTime } from "@/components/time-provider";
import { Empty, EmptyHeader, EmptyTitle } from "@staaash/ui/components/empty";
import {
  FileList,
  type FileListColumn,
  type FileListItem,
} from "@/components/file-list/file-list";
import { useItemSelection } from "@/components/file-list/use-list-selection";
import { useListSort } from "@/components/file-list/use-list-sort";
import { useViewMode } from "@/components/file-list/use-view-mode";
import { formatRelativeTime } from "@/lib/time";

import { SelectionBar } from "../selection-bar";
import {
  TypeAndView,
  toWorkspaceListItem,
  listBackgroundMenu,
} from "../workspace-list-parts";
import { onlyLost } from "../storage-recovery";
import { useCoarsePointer } from "../use-coarse-pointer";
import {
  liveItemMenu,
  useWorkspaceItemActions,
} from "../use-workspace-item-actions";
import { sizeColumn } from "../workspace-item-helpers";
import {
  filterFavoriteItems,
  sortFavoriteItems,
  type FavoriteClientItem,
  type FavoriteFilterType,
  type FavoriteSortKey,
} from "./favorites-helpers";

type FavoritesViewProps = {
  items: FavoriteClientItem[];
  total: number;
};

type FavoriteListItem = FileListItem & { data: FavoriteClientItem };

// Favorites adds optimistic remove and pin on top of the shared list.
// fallow-ignore-next-line complexity
export function FavoritesView({
  items: initialItems,
  total,
}: FavoritesViewProps) {
  const isCoarsePointer = useCoarsePointer();
  const { now, timeZone } = useTime();
  const [view, setView] = useViewMode("favorites");
  const [filterType, setFilterType] = useState<FavoriteFilterType>("all");
  const sort = useListSort<FavoriteSortKey>("favoritedAt", "desc");
  const finder = useListFind("Find in favorites");
  const continuous = useContinuousList({
    name: "favorites",
    items: initialItems,
    total,
    query: {
      sort: sort.key,
      direction: sort.direction,
      filter: filterType,
      find: finder.find,
    },
    load: loadFavorites,
    select: selectFavorites,
  });
  const items = continuous.items;

  // Optimistic changes until the refreshed list arrives.
  const [removedIds, setRemovedIds] = useState<ReadonlySet<string>>(new Set());
  const [pinOverrides, setPinOverrides] = useState<
    Record<string, string | null>
  >({});
  const actions = useWorkspaceItemActions("/favorites");

  const activeItems = useMemo(
    () =>
      items
        .filter(
          (item) =>
            !removedIds.has(item.id) && !actions.trashedIds.has(item.id),
        )
        .map((item) =>
          Object.hasOwn(pinOverrides, item.id)
            ? { ...item, quickAccessPinnedAt: pinOverrides[item.id] ?? null }
            : item,
        ),
    [actions.trashedIds, items, pinOverrides, removedIds],
  );
  const visibleItems = useMemo(
    () =>
      sortFavoriteItems(
        filterFavoriteItems(activeItems, filterType),
        sort.key,
        sort.direction,
      ),
    [activeItems, filterType, sort.direction, sort.key],
  );
  const selectable = visibleItems.filter((item) => !item.storageMutationStatus);

  const unfavorite = async (targets: FavoriteClientItem[]) => {
    setRemovedIds(
      (current) => new Set([...current, ...targets.map((t) => t.id)]),
    );
    const results = await Promise.all(
      targets.map((item) => actions.setFavorite(item, { isFavorite: false })),
    );
    const failed = new Set(
      targets.filter((_, index) => !results[index]).map((t) => t.id),
    );
    if (failed.size > 0) {
      setRemovedIds(
        (current) => new Set([...current].filter((id) => !failed.has(id))),
      );
    }
  };

  const setPinned = async (item: FavoriteClientItem, pinned: boolean) => {
    const previous = item.quickAccessPinnedAt;
    setPinOverrides((current) => ({
      ...current,
      [item.id]: pinned ? new Date().toISOString() : null,
    }));
    const ok = await actions.setFavorite(item, { quickAccessPinned: pinned });
    if (!ok)
      setPinOverrides((current) => ({ ...current, [item.id]: previous }));
  };

  const { selection, selectedItems, targetsFor } = useItemSelection({
    items: selectable,
    loadAll: async () =>
      (await continuous.loadAll()).filter(
        (item) =>
          !item.storageMutationStatus &&
          !removedIds.has(item.id) &&
          !actions.trashedIds.has(item.id),
      ),
    loadNext: async () =>
      (await continuous.loadMore()).filter(
        (item) =>
          !item.storageMutationStatus &&
          !removedIds.has(item.id) &&
          !actions.trashedIds.has(item.id),
      ),
    onFind: finder.show,
    coarse: isCoarsePointer,
    onOpen: actions.open,
  });

  const getActions = (item: FavoriteClientItem) => {
    const pinned = item.quickAccessPinnedAt != null;
    return liveItemMenu(actions, item, targetsFor(item), selection.clear, {
      favorite: { isFavorite: true, run: () => void unfavorite([item]) },
      pin: { pinned, run: () => void setPinned(item, !pinned) },
    });
  };

  const listItems: FavoriteListItem[] = visibleItems.map((item) => ({
    ...toWorkspaceListItem(item),
    flags: item.quickAccessPinnedAt ? (
      <Pin
        aria-label="Pinned"
        className="size-3.5 shrink-0 text-muted-foreground"
        role="img"
      />
    ) : null,
  }));

  const columns: FileListColumn<FavoriteListItem>[] = [
    {
      key: "path",
      label: "Location",
      width: "minmax(0,0.8fr)",
      priority: "wide",
      sortable: true,
      render: (item) => item.data.locationLabel,
    },
    { ...sizeColumn<FavoriteListItem>(), sortable: true },
    {
      key: "favoritedAt",
      label: "Added",
      width: "7rem",
      align: "end",
      sortable: true,
      render: (item) =>
        formatRelativeTime(item.data.favoritedAt, now, timeZone),
    },
  ];

  const backgroundGroups = listBackgroundMenu(
    actions.refresh,
    selection.selectAll,
    selectable.length,
  );

  return (
    <DashboardPageContextMenu
      className="grid min-h-0 content-start gap-4"
      groups={backgroundGroups}
    >
      <PageHeader
        actions={
          <TypeAndView
            type={filterType}
            view={view}
            onTypeChange={setFilterType}
            onViewChange={setView}
          />
        }
        title="Favorites"
      />

      {finder.field}
      <FileList
        loading={continuous}
        coarse={isCoarsePointer}
        columns={columns}
        empty={
          <Empty className="min-h-64">
            <EmptyHeader>
              <EmptyTitle>
                {!continuous.filtered ? "No favorites yet" : "Nothing matches"}
              </EmptyTitle>
            </EmptyHeader>
          </Empty>
        }
        getActions={(item) => getActions(item.data)}
        items={listItems}
        label="Favorites"
        selection={selection}
        sort={sort}
        view={view}
      />

      <SelectionBar
        actions={[
          {
            label: "Download",
            icon: Download,
            disabled: onlyLost(selectedItems),
            onClick: () => void actions.download(selectedItems),
          },
          {
            label: "Move",
            icon: FolderInput,
            disabled: onlyLost(selectedItems),
            onClick: () => {
              void actions.move(selectedItems);
              selection.clear();
            },
          },
          {
            label: "Remove",
            icon: HeartOff,
            onClick: () => {
              void unfavorite(selectedItems);
              selection.clear();
            },
          },
        ]}
        count={selectedItems.length}
        onClear={selection.clear}
        onSelectAll={selection.selectAll}
      />
    </DashboardPageContextMenu>
  );
}
