import type { ReactNode } from "react";

import {
  FileList,
  type FileListColumn,
  type FileListItem,
} from "@/components/file-list/file-list";
import type { buildItemActions } from "@/components/file-list/item-actions";
import { useItemSelection } from "@/components/file-list/use-list-selection";
import { useListSort } from "@/components/file-list/use-list-sort";
import { useViewMode } from "@/components/file-list/use-view-mode";
import { useTime } from "@/components/time-provider";
import { ViewToggle } from "@/components/view-toggle";
import { formatRelativeTime } from "@/lib/time";
import { cn } from "@staaash/ui/utils";

import { Breadcrumbs } from "../breadcrumbs";
import { SelectionBar, type SelectionBarAction } from "../selection-bar";
import { useCoarsePointer } from "../use-coarse-pointer";
import {
  compareListItems,
  formatWorkspaceFileSize,
  sizeColumn,
  sortWorkspaceItems,
} from "../workspace-item-helpers";
import { toWorkspaceListItem } from "../workspace-list-parts";
import { sum, type Row } from "./data";
import { CopiesButton, stackCard } from "./stack-card";
import { CleanUpViewer, useViewer, type SetOf } from "./viewer";

type Item = FileListItem & { data: Row };

/** The files of a review page in their order, and the viewer over them. */
export function useReview(name: string, files: Row[], setOf: SetOf) {
  const [view, setView] = useViewMode(`clean-up-${name}`, "grid");
  const sort = useListSort<"name" | "size" | "at">("size", "desc");
  const rows = sortWorkspaceItems(
    files,
    sort.direction,
    compareListItems(sort.key, (item: Row) => item.at),
  );
  return { rows, setOf, sort, view, setView, viewer: useViewer(rows, setOf) };
}

// Only the rows near the screen are drawn, and there is no more to fetch.
const allLoaded = {
  hasMore: false,
  loading: false,
  error: null,
  loadMore: async () => {},
};

/** The app's own list, so files behave as they do everywhere else. */
export function ReviewList({
  review: { rows, setOf, sort, view, setView, viewer },
  title,
  parents = [],
  filters,
  line,
  notes = [],
  empty,
  menu,
  bar,
  panel,
  onDelete,
}: {
  review: ReturnType<typeof useReview>;
  title: string;
  /** The pages above this one, after the front page. */
  parents?: { id: string; label: string; href: string }[];
  filters?: ReactNode;
  /** Above the list. */
  line?: ReactNode;
  /** Under the list. */
  notes?: ReactNode[];
  empty: ReactNode;
  menu: (
    row: Row,
    picked: Row[],
    clear: () => void,
  ) => ReturnType<typeof buildItemActions>;
  bar: (picked: Row[], clear: () => void) => SelectionBarAction[];
  /** Beside the file in the viewer. */
  panel: ReactNode;
  onDelete?: (picked: Row[]) => void;
}) {
  const coarse = useCoarsePointer();
  const { now, timeZone } = useTime();
  const { selection, selectedItems, targetsFor } = useItemSelection<Row>({
    items: rows,
    coarse,
    onOpen: viewer.open,
    onDelete,
    bandOnItems: true,
  });
  const copiesOf = (row: Row) => {
    const set = setOf(row);
    return set ? (
      <CopiesButton open={() => viewer.open(row)} set={set} />
    ) : null;
  };
  const columns: FileListColumn<Item>[] = [
    { ...sizeColumn<Item>(), sortable: true },
    {
      key: "at",
      label: "Added",
      width: "7rem",
      align: "end",
      sortable: true,
      render: (item) => formatRelativeTime(item.data.at, now, timeZone),
    },
  ];
  return (
    <div className="grid min-h-0 content-start gap-4">
      <header className="flex flex-wrap items-start justify-between gap-x-4.5 gap-y-3">
        <div className="min-w-0 max-sm:flex-1">
          <Breadcrumbs
            items={[
              { id: "home", label: "Clean up space", href: "/clean-up" },
              ...parents,
              { id: "here", label: title, href: "" },
            ]}
          />
        </div>
        {/* Phones: the filters get their own row under the title. */}
        <div className="flex items-center gap-2 max-sm:contents">
          {filters ? (
            <div className="flex flex-wrap items-center gap-2 max-sm:order-1 max-sm:w-full">
              {filters}
            </div>
          ) : null}
          <ViewToggle value={view} onValueChange={setView} />
        </div>
      </header>
      {line}
      <FileList
        card={stackCard({ setOf, open: viewer.open })}
        className={cn("min-w-0", notes.length ? "pb-4" : "pb-16")}
        coarse={coarse}
        columns={columns}
        empty={empty}
        getActions={({ data }) => menu(data, targetsFor(data), selection.clear)}
        items={rows.map((row) => ({
          ...toWorkspaceListItem(row),
          sub: formatWorkspaceFileSize(row.sizeBytes),
          flags: copiesOf(row),
          data: row,
        }))}
        label={title}
        loading={allLoaded}
        selection={selection}
        sort={sort}
        view={view}
      />
      {notes.length ? (
        <div className="grid gap-1 pb-16 text-center text-body text-muted-foreground">
          {notes}
        </div>
      ) : null}
      <SelectionBar
        actions={bar(selectedItems, selection.clear)}
        count={selectedItems.length}
        size={formatWorkspaceFileSize(sum(selectedItems))}
        onClear={selection.clear}
        onSelectAll={selection.selectAll}
      />
      {viewer.row ? <CleanUpViewer panel={panel} viewer={viewer} /> : null}
    </div>
  );
}
