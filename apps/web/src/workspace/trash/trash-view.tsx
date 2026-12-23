import { blockedLabel, contentMissingLabel } from "../storage-recovery";
import { useRefresh } from "@/lib/use-refresh";
import { useContinuousList } from "@/components/file-list/use-continuous-list";
import { useListFind } from "@/components/file-list/use-list-find";
import { loadTrash, selectTrash } from "../list-actions";
import { RotateCcw } from "lucide-react";
import { useMemo, useState } from "react";

import { submitStorageMutationPost } from "@/src/storage-mutation-submit";
import { PageHeader } from "@/components/page-header";
import { confirmAction } from "@/components/confirm-dialog";
import { Button } from "@staaash/ui/components/button";
import { toast } from "@staaash/ui/components/toast";
import { useTime } from "@/components/time-provider";
import { Empty, EmptyHeader, EmptyTitle } from "@staaash/ui/components/empty";
import {
  FileList,
  type FileListColumn,
  type FileListItem,
} from "@/components/file-list/file-list";
import { buildItemActions } from "@/components/file-list/item-actions";
import { TypeFilter } from "@/components/file-list/type-filter";
import { useItemSelection } from "@/components/file-list/use-list-selection";
import { useListSort } from "@/components/file-list/use-list-sort";
import { formatRelativeTime, groupByDate } from "@/lib/time";

import { SelectionBar } from "../selection-bar";
import { useCoarsePointer } from "../use-coarse-pointer";
import {
  WORKSPACE_ITEM_FILTERS,
  filterWorkspaceItems,
  sizeColumn,
  type WorkspaceItemFilterType,
} from "../workspace-item-helpers";
import { moveWithUndo } from "../trash-moves";
import { LockButton, LockedTabs } from "../locked/locked-header";
import { EmptyTrashAction } from "./trash-file-actions";
import {
  sortTrashItems,
  type TrashClientItem,
  daysLeft,
  daysLeftLabel,
  type TrashSortKey,
} from "./trash-helpers";

type TrashViewProps = {
  items: TrashClientItem[];
  total: number;
  retentionDays: number;
  /** Locked's own trash, kept apart from the main one. */
  locked?: boolean;
};

type TrashListItem = FileListItem & { data: TrashClientItem };

const kindPath = (item: TrashClientItem) =>
  item.kind === "folder" ? "folders" : "files";

/** Locked's trash sits under Locked's tabs, with its own Lock button. */
const trashPage = (locked: boolean) =>
  locked
    ? {
        list: "locked-trash",
        title: "Locked trash",
        empty: "Locked's trash is empty",
        before: <LockedTabs value="trash" />,
        after: <LockButton />,
      }
    : { list: "trash", title: "Trash", empty: "Trash is empty" };

export function TrashView({
  items: initialItems,
  total,
  retentionDays,
  locked = false,
}: TrashViewProps) {
  const page = trashPage(locked);
  const refresh = useRefresh();
  const isCoarsePointer = useCoarsePointer();
  const { now, timeZone } = useTime();
  const [filterType, setFilterType] = useState<WorkspaceItemFilterType>("all");
  const sort = useListSort<TrashSortKey>("deletedAt", "desc");
  const finder = useListFind("Find in trash");
  const continuous = useContinuousList({
    name: page.list,
    items: initialItems,
    total,
    query: {
      sort: sort.key,
      direction: sort.direction,
      filter: filterType,
      find: finder.find,
    },
    load: (query) => loadTrash(query, locked),
    select: (query) => selectTrash(query, locked),
  });
  const items = continuous.items;

  const visibleItems = useMemo(
    () =>
      sortTrashItems(
        filterWorkspaceItems(items, filterType),
        sort.key,
        sort.direction,
      ),
    [filterType, items, sort.direction, sort.key],
  );
  const selectable = visibleItems.filter((item) => !item.storageMutationStatus);

  // Trash changes reload the page so the list, the counts and the storage meter agree.
  const run = async (
    targets: TrashClientItem[],
    action: "restore" | "delete",
  ) => {
    if (action === "restore") {
      await moveWithUndo(targets, "restore", () => void refresh());
      return;
    }
    try {
      for (const item of targets) {
        await submitStorageMutationPost({
          action: `/api/files/${kindPath(item)}/${item.id}/delete`,
          logicalAction: `trash-delete:${item.kind}:${item.id}`,
        });
      }
      void refresh();
    } catch (caught) {
      toast.error(caught instanceof Error ? caught.message : "Delete failed.");
    }
  };
  const deleteForever = async (item: TrashClientItem) => {
    const ok = await confirmAction({
      title: `Delete ${item.name} for good?`,
      confirmLabel: "Delete",
      destructive: true,
    });
    if (ok) void run([item], "delete");
  };

  const { selection, selectedItems, targetsFor } = useItemSelection({
    items: selectable,
    loadAll: async () =>
      (await continuous.loadAll()).filter(
        (item) => !item.storageMutationStatus,
      ),
    loadNext: async () =>
      (await continuous.loadMore()).filter(
        (item) => !item.storageMutationStatus,
      ),
    onFind: finder.show,
    coarse: isCoarsePointer,
  });

  const toListItem = (item: TrashClientItem): TrashListItem => ({
    id: item.id,
    kind: item.kind,
    name: item.name,
    mimeType: item.mimeType,
    blocked: blockedLabel(item.storageMutationStatus, item.storageMutationId),
    notice: contentMissingLabel(item.contentMissing, true),
    sub: `From ${item.locationLabel} · ${formatRelativeTime(item.deletedAt, now, timeZone)}`,
    data: item,
  });
  const groups = groupByDate(
    visibleItems,
    (item) => item.deletedAt,
    now,
    timeZone,
    (sort.key === "deletedAt" || sort.key === "left") &&
      sort.direction === "asc",
  ).map((group) => ({
    label: group.label,
    items: group.items.map(toListItem),
  }));

  const columns: FileListColumn<TrashListItem>[] = [
    {
      key: "path",
      label: "Restores to",
      width: "minmax(0,0.8fr)",
      priority: "wide",
      sortable: true,
      render: (item) => (
        <span title={`Restores to ${item.data.restoreTargetLabel}`}>
          {item.data.locationLabel}
        </span>
      ),
    },
    { ...sizeColumn<TrashListItem>(), sortable: true },
    {
      key: "deletedAt",
      label: "Deleted",
      width: "7rem",
      align: "end",
      sortable: true,
      render: (item) => formatRelativeTime(item.data.deletedAt, now, timeZone),
    },
    {
      key: "left",
      label: "Left",
      width: "6rem",
      align: "end",
      sortable: true,
      render: (item) => {
        const days = daysLeft(
          item.data.deletedAt,
          retentionDays,
          now,
          timeZone,
        );
        return (
          <span className={days <= 3 ? "text-warning-foreground" : undefined}>
            {daysLeftLabel(days)}
          </span>
        );
      },
    },
  ];

  return (
    <div className="grid min-h-0 content-start gap-4">
      <PageHeader
        actions={
          <>
            {page.before}
            <TypeFilter
              options={WORKSPACE_ITEM_FILTERS}
              value={filterType}
              onValueChange={setFilterType}
            />
            <EmptyTrashAction disabled={total === 0} locked={locked} />
            {page.after}
          </>
        }
        title={page.title}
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
                {continuous.filtered ? "Nothing matches" : page.empty}
              </EmptyTitle>
            </EmptyHeader>
          </Empty>
        }
        getActions={({ data: item }) => {
          const targets = targetsFor(item);
          return buildItemActions({
            name: item.name,
            kind: item.kind,
            count: targets.length,
            restore: () => void run(targets, "restore"),
            // Folders leave trash with Empty trash, which removes the whole tree.
            deleteForever:
              item.kind === "file" && targets.length === 1
                ? () => void deleteForever(item)
                : undefined,
          });
        }}
        groups={groups}
        items={groups.flatMap((group) => group.items)}
        label="Trash"
        quickActions={({ data: item }) => (
          <Button
            aria-label={`Restore ${item.name}`}
            size="icon-sm"
            title="Restore"
            variant="ghost-muted"
            onClick={(event) => {
              event.stopPropagation();
              void run([item], "restore");
            }}
          >
            <RotateCcw aria-hidden />
          </Button>
        )}
        selection={selection}
        sort={sort}
      />

      <SelectionBar
        actions={[
          {
            label: "Restore",
            icon: RotateCcw,
            onClick: () => void run(selectedItems, "restore"),
          },
        ]}
        count={selectedItems.length}
        onClear={selection.clear}
        onSelectAll={selection.selectAll}
      />
    </div>
  );
}
