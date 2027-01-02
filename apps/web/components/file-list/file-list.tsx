import { VirtualSection } from "./virtual-rows";
import { ListLoadingRow, type ListLoading } from "./list-loading";
import { ArrowDown, ArrowUp, Check, MoreHorizontal, Play } from "lucide-react";
import {
  Fragment,
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
  type RefObject,
  type CSSProperties,
  type HTMLAttributes,
  type ReactNode,
} from "react";
import type { LucideIcon } from "lucide-react";

import {
  DashboardMenuItems,
  useItemContextMenu,
  type DashboardContextMenuGroup,
} from "@/src/dashboard-context-menu";
import { ItemTypeIcon } from "@staaash/ui/item-type-icon";
import { folderColorStyle } from "@/lib/folder-color";
import { getItemVisual } from "@staaash/ui/item-visuals";
import { WorkspaceActionSheet } from "./action-sheet";
import { matchedWords, startNearMatch } from "@/lib/matched-words";
import { MiddleName } from "@staaash/ui/components/middle-name";
import { Button } from "@staaash/ui/components/button";
import { Menu, MenuPopup } from "@staaash/ui/components/menu";
import { canHaveThumbnail } from "@staaash/config/media-types";
import { cn } from "@staaash/ui/utils";
import { privateFileUrl } from "@/lib/private-viewer";

import type { ListSelection } from "./use-list-selection";

export type FileListItem = {
  id: string;
  kind: "folder" | "file";
  name: string;
  mimeType?: string | null;
  /** A custom folder icon. */
  icon?: LucideIcon;
  /** A folder color: a swatch name or a custom "#rrggbb". */
  color?: string | null;
  /** Thumbnails of photos inside a folder, peeking out of its card. */
  previewUrls?: string[];
  thumbnailUrl?: string | null;
  /** Why the item cannot be used right now, such as a storage operation. */
  blocked?: ReactNode;
  /** A problem with an item that still works, shown in place of `sub`. */
  notice?: ReactNode;
  /** Shown faded: cut items, items in trash. */
  dimmed?: boolean;
  /** Small marks after the name: shared, favorite. */
  flags?: ReactNode;
  /** Second line on phones and in grid cards. */
  sub?: ReactNode | (() => ReactNode);
};

export type FileListColumn<T> = {
  key: string;
  label: string;
  /** A CSS grid track, such as "7rem" or "minmax(0,1fr)". */
  width: string;
  align?: "end";
  /** "wide" columns only show when the list has room for all of them. */
  priority?: "wide";
  render: (item: T) => ReactNode;
  sortable?: boolean;
};

type FileListSort = {
  key: string;
  direction: "asc" | "desc";
  onSort: (key: string) => void;
};

type FileListGroup<T> = { label: string; items: T[] };

/** A large card that a page draws itself. */
export type FileListCard<T> = {
  className: (selected: boolean) => string;
  render: (item: T, parts: { check: ReactNode; more: ReactNode }) => ReactNode;
};

type FileListProps<T extends FileListItem> = {
  label: string;
  loading?: ListLoading;
  items: T[];
  groups?: FileListGroup<T>[];
  columns: FileListColumn<T>[];
  view?: "list" | "grid";
  selection: ListSelection;
  coarse: boolean;
  /** Off for pages with nothing to do with a selection: no check marks, and
   * touch cards get a "…" of their own. */
  selectable?: boolean;
  getActions?: (item: T) => DashboardContextMenuGroup[];
  /** Quick buttons at the end of a row on hover, before "More actions". */
  quickActions?: (item: T) => ReactNode;
  /** Replaces the name, for inline rename. */
  renderName?: (item: T) => ReactNode | undefined;
  /** Extra props per item, for drag and drop. */
  itemProps?: (item: T) => HTMLAttributes<HTMLDivElement>;
  /** Extra classes per item, for drop targets and highlights. */
  itemClassName?: (item: T) => string | undefined;
  sort?: FileListSort;
  /** Column titles above the rows. */
  head?: boolean;
  /** The second line shows on narrow lists only, where columns hide, or
   * always when it says something the columns don't. */
  subline?: "narrow" | "always";
  /** Room at the row's end for wider quick actions, such as "Copy link". */
  quickActionsWidth?: string;
  /** Grid cards as square tiles: photos and videos without a caption. */
  tiles?: boolean;
  /** Grid cards drawn by the page, with the list's selection and menus. */
  card?: FileListCard<T>;
  empty?: ReactNode;
  /** Rendered after the items, inside the list. */
  children?: ReactNode;
  /**
   * Cells before the first item, in the list's own layout: a new-folder row,
   * files still uploading. Each needs a key.
   */
  leading?: ReactNode[];
  /** An item being named before it exists, drawn like the others, first. */
  draft?: { item: FileListItem; name: ReactNode };
  className?: string;
};

// Fixed, because each row is its own grid: an auto track would size per row
// and pull the cells away from the header. Room for More and one icon button.
const actionsTrack = (quick: boolean) => (quick ? "4.25rem" : "2.25rem");

export function ItemIcon({
  item,
  className,
}: {
  item: Pick<FileListItem, "kind" | "mimeType" | "icon" | "color"> & {
    name?: string;
  };
  className?: string;
}) {
  const tint = item.kind === "folder" ? folderColorStyle(item.color) : null;
  if (tint) {
    return (
      <span
        className={cn(
          "inline-flex size-5 shrink-0 items-center justify-center rounded-sm",
          className,
        )}
        style={{ background: tint.tile }}
      >
        <ItemTypeIcon
          className="inline-flex"
          color={tint.color}
          icon={item.icon}
          size={16}
          tone="plain"
          visual={getItemVisual(item.kind, item.mimeType, item.name)}
        />
      </span>
    );
  }
  return (
    <ItemTypeIcon
      className={cn(
        "inline-flex size-5 shrink-0 items-center justify-center",
        className,
      )}
      icon={item.icon}
      size={18}
      tone="plain"
      visual={getItemVisual(item.kind, item.mimeType, item.name)}
    />
  );
}

/** Up to two photos tucked into a folder shape, for grid folder cards. */
function FolderPeek({
  urls,
  color,
  className,
}: {
  urls: string[];
  color: string | null;
  className?: string;
}) {
  const [failed, setFailed] = useState<string[]>([]);
  const shown = urls.filter((url) => !failed.includes(url));
  const photo =
    "absolute top-[12%] aspect-4/3 w-[44%] rounded-md object-cover shadow-[0_2px_6px_rgb(0_0_0/0.3)]";
  return (
    <span
      className={cn(
        "relative flex aspect-4/3 overflow-hidden rounded-lg bg-muted",
        className,
      )}
      style={
        color
          ? { background: `color-mix(in oklab, ${color} 12%, transparent)` }
          : undefined
      }
    >
      {shown.slice(0, 2).map((url, index) => (
        <img
          alt=""
          className={cn(
            photo,
            index === 0 ? "left-[36%] rotate-6" : "left-[20%] -rotate-8",
          )}
          decoding="async"
          draggable={false}
          key={url}
          loading="lazy"
          src={url}
          style={{ zIndex: 2 - index }}
          onError={() => setFailed((list) => [...list, url])}
        />
      ))}
      <svg
        aria-hidden
        className="absolute bottom-[6%] left-[12%] z-3 h-[56%] w-[76%]"
        preserveAspectRatio="none"
        viewBox="0 0 100 60"
      >
        <path
          d="M0 8a6 6 0 0 1 6-6h24l6 6h58a6 6 0 0 1 6 6v40a6 6 0 0 1-6 6H6a6 6 0 0 1-6-6z"
          fill={
            color
              ? `color-mix(in oklab, ${color} 38%, var(--card))`
              : "color-mix(in oklab, var(--foreground) 14%, var(--card))"
          }
        />
      </svg>
    </span>
  );
}

type PreviewItem = Pick<
  FileListItem,
  "kind" | "mimeType" | "icon" | "thumbnailUrl" | "color" | "previewUrls"
>;

const tintOf = (item: PreviewItem) =>
  item.kind === "folder" ? (folderColorStyle(item.color)?.color ?? null) : null;

export function ItemPreview({
  item,
  className,
  iconClassName = "size-10 [&_svg]:size-8",
  fit = "cover",
}: {
  item: PreviewItem;
  className?: string;
  iconClassName?: string;
  fit?: "cover" | "contain";
}) {
  const tint = tintOf(item);
  const peek = item.kind === "folder" ? (item.previewUrls ?? []) : [];
  if (peek.length > 0) {
    return <FolderPeek className={className} color={tint} urls={peek} />;
  }
  return (
    <PreviewTile
      className={className}
      fit={fit}
      iconClassName={iconClassName}
      item={item}
      tint={tint}
    />
  );
}

const RETRIED_THUMBNAILS = /^\/(?:api\/files\/files|s)\//;
const THUMBNAIL_RETRY_DELAYS_MS = [3_000, 10_000, 30_000];

/**
 * How long a tile waits before asking again for a thumbnail that was not
 * ready, or null to keep the icon. A miss queues the thumbnail, in the drive
 * and on a share page, so asking back shows it without a reload.
 */
const thumbnailRetryDelay = (url: string, failures: number) =>
  RETRIED_THUMBNAILS.test(url)
    ? (THUMBNAIL_RETRY_DELAYS_MS[failures - 1] ?? null)
    : null;

type ThumbnailMiss = { url: string; failures: number; waiting: boolean };

// The ref and onError can both see one failure; count it once.
const countMiss = (
  previous: ThumbnailMiss | null,
  url: string,
): ThumbnailMiss =>
  previous?.url === url && previous.waiting
    ? previous
    : {
        url,
        failures: (previous?.url === url ? previous.failures : 0) + 1,
        waiting: true,
      };

/**
 * The thumbnail URL to load now, or null while waiting to ask again. A retry
 * keeps the icon until its picture loads instead of blanking the tile.
 */
function useThumbnail(thumbnailUrl: string | null | undefined) {
  const [miss, setMiss] = useState<ThumbnailMiss | null>(null);
  const [loadedUrl, setLoadedUrl] = useState<string | null>(null);
  const current = thumbnailUrl && miss?.url === thumbnailUrl ? miss : null;
  const delay = current?.waiting
    ? thumbnailRetryDelay(current.url, current.failures)
    : null;
  useEffect(() => {
    if (!current || delay === null) return;
    const timer = setTimeout(
      () => setMiss({ ...current, waiting: false }),
      delay,
    );
    return () => clearTimeout(timer);
  }, [current, delay]);
  const url =
    !thumbnailUrl || current?.waiting
      ? null
      : current
        ? `${thumbnailUrl}${thumbnailUrl.includes("?") ? "&" : "?"}try=${current.failures}`
        : thumbnailUrl;
  return {
    url,
    shown: url !== null && (!current || loadedUrl === url),
    fail: () => {
      if (thumbnailUrl)
        setMiss((previous) => countMiss(previous, thumbnailUrl));
    },
    load: () => setLoadedUrl(url),
  };
}

/** The thumbnail when there is one, the icon while it's missing or broken. */
function PreviewTile({
  item,
  tint,
  className,
  iconClassName,
  fit,
}: {
  item: PreviewItem;
  tint: string | null;
  className?: string;
  iconClassName: string;
  fit: "cover" | "contain";
}) {
  const { url, shown, fail, load } = useThumbnail(item.thumbnailUrl);
  return (
    <span
      className={cn(
        "relative flex aspect-4/3 items-center justify-center overflow-hidden rounded-lg bg-muted",
        className,
      )}
      style={
        tint
          ? { background: `color-mix(in oklab, ${tint} 16%, transparent)` }
          : undefined
      }
    >
      {url ? (
        <img
          alt=""
          className={cn(
            "absolute inset-0 size-full",
            fit === "cover" ? "object-cover" : "object-contain",
            !shown && "opacity-0",
          )}
          decoding="async"
          draggable={false}
          loading="lazy"
          ref={(img) => {
            // A cached image can settle before React listens; catch that on
            // mount.
            if (!img?.complete) return;
            if (img.naturalWidth === 0) fail();
            else load();
          }}
          src={url}
          onError={fail}
          onLoad={load}
        />
      ) : null}
      {shown ? null : <ItemIcon className={iconClassName} item={item} />}
    </span>
  );
}

/** A row's thumbnail, or its type icon (on a tile on phones). */
function RowLead({
  item,
  className,
}: {
  item: PreviewItem;
  className?: string;
}) {
  if (!item.thumbnailUrl) {
    return (
      <span
        className={cn(
          "grid size-full place-items-center rounded-lg max-sm:bg-hover",
          className,
        )}
      >
        <ItemIcon item={item} />
      </span>
    );
  }
  return (
    <span className={cn("relative block size-full", className)}>
      <ItemPreview
        className="aspect-square size-full rounded-md inset-ring inset-ring-foreground/8 max-sm:rounded-lg"
        iconClassName="size-5"
        item={item}
      />
      {item.mimeType?.startsWith("video/") ? (
        <span className="absolute right-0.5 bottom-0.5 grid size-3 place-items-center rounded-xs bg-black/55 text-white">
          <Play aria-hidden className="size-2 fill-current" />
        </span>
      ) : null}
    </span>
  );
}

function CheckMark({ selected }: { selected: boolean }) {
  return (
    <span
      aria-hidden
      className={cn(
        "flex size-4 items-center justify-center rounded-sm border border-input bg-card text-primary-foreground opacity-0 transition-opacity duration-100 group-hover/item:opacity-100",
        selected && "border-primary bg-primary opacity-100",
      )}
      data-check
    >
      {selected ? <Check className="size-3" strokeWidth={3} /> : null}
    </span>
  );
}

/** `edge` picks the item to focus first when an arrow key opens the menu. */
type OpenMoreMenu = (
  id: string,
  button: HTMLElement,
  edge?: "first" | "last",
) => void;

/** Opens the list's shared menu next to this button, or the phone sheet. */
function MoreActions({
  id,
  menu,
  name,
  onOpenSheet,
  coarse,
}: {
  id: string;
  menu: RefObject<OpenMoreMenu | null>;
  name: string;
  onOpenSheet: () => void;
  coarse: boolean;
}) {
  return (
    <Button
      aria-haspopup={coarse ? "dialog" : "menu"}
      aria-label={`Actions for ${name}`}
      size="icon-sm"
      variant="ghost-muted"
      onClick={(event) => {
        event.stopPropagation();
        if (coarse) onOpenSheet();
        else menu.current?.(id, event.currentTarget);
      }}
      // Arrows open the menu, as on any menu button, instead of moving the
      // list selection.
      onKeyDown={(event) => {
        if (coarse) return;
        if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
        event.preventDefault();
        event.stopPropagation();
        menu.current?.(
          id,
          event.currentTarget,
          event.key === "ArrowDown" ? "first" : "last",
        );
      }}
    >
      <MoreHorizontal aria-hidden />
    </Button>
  );
}

/**
 * The list's one "…" menu. Its state stays here, so opening it draws only
 * the menu, not every item. Items keep plain buttons instead of a menu each.
 */
function SharedMoreMenu({
  ref,
  actionsFor,
}: {
  ref: RefObject<OpenMoreMenu | null>;
  actionsFor: (id: string) => DashboardContextMenuGroup[];
}) {
  const [target, setTarget] = useState<{
    id: string;
    button: HTMLElement;
    edge?: "first" | "last";
  } | null>(null);
  const [open, setOpen] = useState(false);
  const popup = useRef<HTMLDivElement>(null);
  useImperativeHandle(ref, () => (id, button, edge) => {
    setTarget({ id, button, edge });
    setOpen(true);
  });
  useEffect(() => {
    target?.button.setAttribute("aria-expanded", String(open));
  }, [target, open]);
  const groups = target ? actionsFor(target.id) : [];
  return (
    <Menu
      open={open && groups.length > 0}
      onOpenChange={(next) => {
        if (!next) setOpen(false);
      }}
      onOpenChangeComplete={(opened) => {
        if (!opened || !target?.edge) return;
        const items = popup.current?.querySelectorAll<HTMLElement>(
          "[role=menuitem]:not([aria-disabled=true])",
        );
        (target.edge === "first"
          ? items?.[0]
          : items?.[items.length - 1]
        )?.focus();
      }}
    >
      <MenuPopup
        align="end"
        anchor={target?.button}
        // Named like the "…" button that opened it, for screen readers.
        aria-label={target?.button.ariaLabel ?? undefined}
        className="min-w-56"
        ref={popup}
        // Back to "…", unless an action already moved focus, like Rename.
        finalFocus={() => {
          const active = document.activeElement;
          const stillHere =
            !active ||
            active === document.body ||
            active.closest("[role=menu]");
          return stillHere ? (target?.button ?? true) : false;
        }}
      >
        <DashboardMenuItems groups={groups} />
      </MenuPopup>
    </Menu>
  );
}

/**
 * The one file list: rows or cards, selection, keyboard, right-click and
 * touch actions. Pages decide the columns and the actions.
 */
// The list shell: head, sections, empty state, rubber band and phone sheet.
// fallow-ignore-next-line complexity
export function FileList<T extends FileListItem>({
  label,
  loading,
  items,
  groups,
  columns,
  view = "list",
  selection,
  coarse,
  selectable = true,
  getActions,
  quickActions,
  renderName,
  itemProps,
  itemClassName,
  sort,
  head = true,
  subline = "narrow",
  quickActionsWidth,
  tiles = false,
  card,
  empty,
  children,
  leading: after = [],
  draft,
  className,
}: FileListProps<T>) {
  const [sheetItem, setSheetItem] = useState<T | null>(null);
  const sections = groups ?? [{ label: "", items }];
  const isEmpty = sections.every((section) => section.items.length === 0);
  // One "…" menu and one right-click menu serve every item. Each builds the
  // item's actions only when it opens, so a click that changes the selection
  // does not rebuild a menu per item.
  const moreMenu = useRef<OpenMoreMenu>(null);
  const actionsFor = (id: string) => {
    const item = sections
      .flatMap((section) => section.items)
      .find((candidate) => candidate.id === id);
    return item && !item.blocked ? (getActions?.(item) ?? []) : [];
  };
  const itemMenu = useItemContextMenu(actionsFor, coarse);

  // Touch rows show only "More"; quick actions are for pointers.
  const actions = coarse
    ? actionsTrack(false)
    : (quickActionsWidth ?? actionsTrack(Boolean(quickActions)));
  const tracks = (visible: FileListColumn<T>[], name = "minmax(0,1fr)") =>
    [name, ...visible.map((c) => c.width), actions].join(" ");
  const style = {
    "--cols-sm": ["minmax(0,1fr)", actions].join(" "),
    "--cols-md": tracks(columns.filter((c) => c.priority !== "wide")),
    // On very wide screens the name stops growing, so size and date stay
    // next to it.
    "--cols-lg": tracks(columns, "minmax(0,56rem)"),
  } as CSSProperties;
  const gridCols =
    "grid grid-cols-(--cols-sm) items-center gap-x-3 @xl/list:grid-cols-(--cols-md) @4xl/list:grid-cols-(--cols-lg)";
  const columnCell = (column: FileListColumn<T>) =>
    cn(
      "hidden truncate text-meta text-muted-foreground tabular-nums",
      column.priority === "wide" ? "@4xl/list:block" : "@xl/list:block",
      column.align === "end" && "text-right",
    );

  const hasRows = !isEmpty || after.length > 0 || Boolean(draft);
  const hasHead = view === "list" && head && hasRows && columns.length > 0;
  const headerRows = Number(hasHead);
  // One row renderer for list and grid, with every optional part a page can
  // pass. A draft has no `real` item: it is not selectable and has no actions.
  // fallow-ignore-next-line complexity
  const renderCell = (
    item: FileListItem,
    real: T | undefined,
    index: number,
    items: readonly FileListItem[],
    draftName?: ReactNode,
  ) => {
    const selected = selection.selected.has(item.id);
    // Neighboring selected rows join into one block, like a music queue.
    const joinsAbove =
      selected && selection.selected.has(items[index - 1]?.id ?? "");
    const joinsBelow =
      selected && selection.selected.has(items[index + 1]?.id ?? "");
    const disabled = Boolean(item.blocked) || !real;
    const sub = typeof item.sub === "function" ? item.sub() : item.sub;
    const status = item.blocked || item.notice;
    const hasActions = Boolean(getActions) && !disabled;
    const base = real
      ? {
          ...selection.itemProps(item.id, { disabled }),
          "aria-rowindex":
            loading && !groups ? index + headerRows + 1 : undefined,
          "data-item-menu": hasActions ? item.id : undefined,
        }
      : {};
    const extra = !real || disabled ? {} : (itemProps?.(real) ?? {});
    // Grid cards wrap long names onto a second line before cutting.
    const name =
      draftName ??
      (real && renderName?.(real)) ??
      (view === "grid" ? (
        <MiddleName className="font-medium" lines={3} name={item.name} />
      ) : (
        <MiddleName className="font-medium" name={item.name} />
      ));
    const moreActions = hasActions ? (
      <MoreActions
        coarse={coarse}
        id={item.id}
        menu={moreMenu}
        name={item.name}
        onOpenSheet={() => real && setSheetItem(real)}
      />
    ) : null;

    if (view === "grid" && card && real)
      return (
        <div
          key={item.id}
          {...base}
          className={cn(
            "group/item relative min-w-0 cursor-default outline-none select-none focus-visible:ring-2 focus-visible:ring-ring",
            card.className(selected),
          )}
          role="row"
        >
          <div className="contents" role="gridcell">
            {card.render(real, {
              check:
                coarse && !selected ? null : <CheckMark selected={selected} />,
              more: coarse ? null : moreActions,
            })}
          </div>
        </div>
      );
    return view === "grid" ? (
      <div
        key={item.id}
        {...extra}
        {...base}
        className={cn(
          // content-start: a card stretched by a taller neighbor keeps its
          // name and date at the top instead of spreading them apart.
          "group/item relative grid min-w-0 cursor-default content-start gap-1.5 rounded-xl border border-transparent p-1.5 outline-none select-none focus-visible:ring-2 focus-visible:ring-ring",
          real && !selected && "hover:bg-hover",
          (selected || !real) && "border-primary/45 bg-primary/9",
          (item.dimmed || (real && disabled)) && "text-muted-foreground",
          real && itemClassName?.(real),
        )}
        role="row"
      >
        <div className="contents" role="gridcell">
          <ItemPreview
            className={tiles ? "aspect-square" : undefined}
            item={item}
          />
          {real && selectable ? (
            <span className="absolute top-3 left-3">
              <CheckMark selected={selected} />
            </span>
          ) : null}
          {/* Touch cards have no "…": press and hold selects, and the
                selection offers the actions. */}
          {moreActions && !(coarse && selectable) ? (
            <span
              className={cn(
                "absolute top-2.5 right-2.5 rounded-md bg-card/90 shadow-raised",
                !coarse &&
                  !selected &&
                  "opacity-0 group-hover/item:opacity-100 focus-within:opacity-100",
              )}
            >
              {moreActions}
            </span>
          ) : null}
          {/* Timeline tiles show photos bare; the name is in the tooltip. */}
          {tiles && item.thumbnailUrl ? (
            <span className="sr-only">{item.name}</span>
          ) : (
            // Icon and marks sit in boxes one line tall, so they center on
            // the name's first line however many lines it wraps to.
            <span className="flex min-w-0 items-start gap-2 px-1 pb-0.5 text-body">
              <span className="flex h-lh shrink-0 items-center">
                <ItemIcon className="size-5 [&_svg]:size-4" item={item} />
              </span>
              <span className="min-w-0 flex-1">{name}</span>
              {item.flags ? (
                <span className="flex h-lh shrink-0 items-center">
                  {item.flags}
                </span>
              ) : null}
            </span>
          )}
          {(status || sub) && (!tiles || status) ? (
            // Starts under the name, past the icon (px-1, size-5, gap-2).
            <span className="truncate pr-1 pl-8 text-label text-muted-foreground">
              {status || sub}
            </span>
          ) : null}
        </div>
      </div>
    ) : (
      <div
        key={item.id}
        {...extra}
        {...base}
        className={cn(
          gridCols,
          "group/item relative min-h-11 cursor-default rounded-lg px-1.5 py-1 text-body outline-none select-none focus-visible:ring-2 focus-visible:ring-ring max-md:min-h-14",
          real && !selected && "hover:bg-hover",
          (selected || !real) && "bg-selected",
          joinsAbove && "rounded-t-none",
          joinsBelow && "rounded-b-none",
          (item.dimmed || (real && disabled)) && "text-muted-foreground",
          real && itemClassName?.(real),
        )}
        role="row"
      >
        <span className="flex min-w-0 items-center gap-2.5" role="gridcell">
          {/* The checkbox takes the icon's place on hover or when selected,
                so no column is kept empty for it. Touch selects by long press. */}
          <span className="relative grid size-7 shrink-0 place-items-center max-sm:size-10">
            <RowLead
              className={cn(
                selectable &&
                  !coarse &&
                  cn(
                    real && "group-hover/item:opacity-0",
                    selected && "opacity-0",
                  ),
              )}
              item={item}
            />
            {!real || !selectable ? null : coarse ? (
              selected ? (
                <span
                  aria-hidden
                  className="absolute -right-1 -bottom-1 grid size-4.5 place-items-center rounded-full bg-primary text-primary-foreground ring-2 ring-card"
                >
                  <Check className="size-3" strokeWidth={3} />
                </span>
              ) : null
            ) : (
              <span className="absolute inset-0 grid place-items-center">
                <CheckMark selected={selected} />
              </span>
            )}
          </span>
          <span className="grid min-w-0 flex-1">
            <span className="flex min-w-0 items-center gap-1.5">
              {/* A field fills the name's room and stays on one line, like
                  the name; a name keeps its flags beside it. */}
              <span className="min-w-0 has-[textarea]:flex-1 [&_textarea]:whitespace-pre">
                {name}
              </span>
              {item.flags}
            </span>
            {status ? (
              <span className="truncate text-label text-muted-foreground">
                {status}
              </span>
            ) : sub ? (
              <span
                className={cn(
                  "truncate text-label text-muted-foreground",
                  subline === "narrow" &&
                    columns.length > 0 &&
                    "@xl/list:hidden",
                )}
              >
                {sub}
              </span>
            ) : null}
          </span>
        </span>
        {columns.map((column) => (
          <span className={columnCell(column)} key={column.key} role="gridcell">
            {real && column.render(real)}
          </span>
        ))}
        <span
          className={cn(
            "flex items-center justify-end gap-0.5",
            !coarse &&
              "opacity-0 group-hover/item:opacity-100 group-aria-selected/item:opacity-100 focus-within:opacity-100",
          )}
          role="gridcell"
        >
          {coarse || disabled || !real ? null : quickActions?.(real)}
          {moreActions}
        </span>
      </div>
    );
  };
  const renderItem = (item: T, index: number, items: T[]) =>
    renderCell(item, item, index, items);
  const leading = draft
    ? [renderCell(draft.item, undefined, 0, [], draft.name), ...after]
    : after;

  return (
    <div
      className={cn("@container/list relative min-w-0", className)}
      style={style}
      onContextMenu={itemMenu.onContextMenu}
    >
      <div
        {...selection.listProps}
        aria-label={label}
        aria-multiselectable={hasRows || undefined}
        aria-rowcount={
          !hasRows
            ? undefined
            : groups
              ? -1
              : (loading?.total ?? items.length) + headerRows
        }
        data-file-list
        className="relative min-h-40 rounded-lg focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-ring/60"
        role={hasRows ? "grid" : "region"}
      >
        {hasHead ? (
          <div
            className={cn(
              gridCols,
              "sticky top-0 z-10 hidden h-9 border-b border-border bg-card px-1.5 text-label font-medium text-muted-foreground @xl/list:grid",
            )}
            data-list-head
            role="row"
          >
            <SortHead label="Name" sortKey="name" sort={sort} />
            {columns.map((column) =>
              column.sortable && sort ? (
                <SortHead
                  align={column.align}
                  className={columnCell(column)}
                  key={column.key}
                  label={column.label}
                  sort={sort}
                  sortKey={column.key}
                />
              ) : (
                <span
                  className={cn(columnCell(column), "text-label font-medium")}
                  key={column.key}
                  role="columnheader"
                >
                  {column.label}
                </span>
              ),
            )}
            <span role="columnheader">
              <span className="sr-only">Actions</span>
            </span>
          </div>
        ) : null}

        {isEmpty && leading.length === 0 && !loading?.loading && !loading?.error
          ? empty
          : null}

        {(isEmpty && leading.length > 0
          ? [{ label: "", items: [] as T[] }]
          : sections.filter((section) => section.items.length > 0)
        ).map((section, index) => (
          <VirtualSection
            key={section.label}
            virtual={Boolean(loading)}
            browse={loading?.browse}
            label={section.label}
            items={section.items}
            layout={
              view === "list"
                ? "list"
                : card
                  ? "large"
                  : tiles
                    ? "tiles"
                    : "grid"
            }
            leading={index === 0 ? leading : []}
            renderItem={renderItem}
          />
        ))}
        {children}
        {selection.rubberBand ? (
          <div
            aria-hidden
            className="pointer-events-none absolute z-20 rounded-xs border border-primary/45 bg-primary/8"
            style={{
              left: Math.min(
                selection.rubberBand.startX,
                selection.rubberBand.currentX,
              ),
              top: Math.min(
                selection.rubberBand.startY,
                selection.rubberBand.currentY,
              ),
              width: Math.abs(
                selection.rubberBand.currentX - selection.rubberBand.startX,
              ),
              height: Math.abs(
                selection.rubberBand.currentY - selection.rubberBand.startY,
              ),
            }}
          />
        ) : null}
      </div>
      {loading ? (
        // Files on their way in already fill an empty folder.
        <ListLoadingRow {...loading} total={loading.total || leading.length} />
      ) : null}
      {itemMenu.menu}
      <SharedMoreMenu actionsFor={actionsFor} ref={moreMenu} />
      <WorkspaceActionSheet
        groups={sheetItem ? (getActions?.(sheetItem) ?? []) : []}
        item={
          sheetItem && {
            name: sheetItem.name,
            sub:
              typeof sheetItem.sub === "function"
                ? sheetItem.sub()
                : sheetItem.sub,
            preview: (
              <ItemPreview
                className="aspect-square w-12 shrink-0 rounded-lg"
                iconClassName="size-6 [&_svg]:size-6"
                item={sheetItem}
              />
            ),
          }
        }
        open={sheetItem !== null}
        onOpenChange={(open) => {
          if (!open) setSheetItem(null);
        }}
      />
    </div>
  );
}

// Header cells show sort state, direction and alignment.
// fallow-ignore-next-line complexity
function SortHead({
  label,
  sortKey,
  sort,
  align,
  className,
}: {
  label: string;
  sortKey: string;
  sort?: FileListSort;
  align?: "end";
  className?: string;
}) {
  if (!sort) {
    return (
      <span className={className} role="columnheader">
        {label}
      </span>
    );
  }
  const active = sort.key === sortKey;
  const Arrow = sort.direction === "asc" ? ArrowUp : ArrowDown;
  return (
    <span
      aria-sort={
        active
          ? sort.direction === "asc"
            ? "ascending"
            : "descending"
          : "none"
      }
      className={cn(className, "flex", align === "end" && "justify-end")}
      role="columnheader"
    >
      <button
        className={cn(
          "inline-flex cursor-pointer items-center gap-1 rounded-sm text-label font-medium outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring",
          active && "text-foreground",
        )}
        type="button"
        onClick={() => sort.onSort(sortKey)}
      >
        {label}
        {active ? <Arrow aria-hidden className="size-3" /> : null}
      </button>
    </span>
  );
}

/** Signed-in thumbnail URL, for files that can have one. */
export const thumbnailUrlFor = (file: {
  id: string;
  kind: "file" | "folder";
  name: string;
  mimeType?: string | null;
  storageRevision?: number;
  contentMissing?: boolean;
}) =>
  file.kind === "file" &&
  !file.contentMissing &&
  canHaveThumbnail(file.mimeType ?? "", file.name)
    ? privateFileUrl(file, "thumbnail")
    : null;

/** The name with the matched part marked. */
export function Highlight({ text, query }: { text: string; query: string }) {
  const at = query ? text.toLowerCase().indexOf(query.toLowerCase()) : -1;
  if (at < 0) return <>{text}</>;
  return (
    <>
      {text.slice(0, at)}
      <mark className="rounded-xs bg-primary/20 text-foreground">
        {text.slice(at, at + query.length)}
      </mark>
      {text.slice(at + query.length)}
    </>
  );
}

/** Text from inside a file with the searched words marked, as search matched them. */
export function HighlightWords({
  text,
  query,
}: {
  text: string;
  query: string;
}) {
  const shown = startNearMatch(text, query);
  const ranges = matchedWords(shown, query);
  return (
    <>
      {ranges.map(([start, end], index) => (
        <Fragment key={start}>
          {shown.slice(ranges[index - 1]?.[1] ?? 0, start)}
          <mark className="rounded-xs bg-primary/20 text-foreground">
            {shown.slice(start, end)}
          </mark>
        </Fragment>
      ))}
      {shown.slice(ranges.at(-1)?.[1] ?? 0)}
    </>
  );
}
