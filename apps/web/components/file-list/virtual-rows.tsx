import { useVirtualizer, type VirtualItem } from "@tanstack/react-virtual";
import { useMediaQuery } from "@/src/workspace/use-media-query";
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";

const layouts = {
  list: "grid gap-px",
  grid: "grid grid-cols-[repeat(auto-fill,minmax(10.5rem,1fr))] gap-2",
  tiles: "grid grid-cols-[repeat(auto-fill,minmax(7rem,1fr))] gap-2",
};
const layoutFor = (grid: boolean, tiles: boolean) =>
  layouts[grid ? (tiles ? "tiles" : "grid") : "list"];

const GAP = 8;

/** Columns the auto-fill grid makes at this width; one for a list. */
const columnsFor = (width: number, grid: boolean, tiles: boolean) =>
  grid
    ? Math.max(1, Math.floor((width + GAP) / ((tiles ? 112 : 168) + GAP)))
    : 1;

const rowHeight = (
  width: number,
  columns: number,
  grid: boolean,
  tiles: boolean,
  mobile: boolean,
) => {
  if (!grid) return mobile ? 56 : 44;
  const cardWidth = (width - (columns - 1) * GAP) / columns;
  return tiles ? cardWidth + GAP : cardWidth * 0.75 + 76;
};

/** The cells the mounted rows hold, and where the first row starts. */
const mountedCells = (rows: VirtualItem[], columns: number, cells: number) => ({
  first: (rows[0]?.index ?? 0) * columns,
  last: Math.min(cells, ((rows.at(-1)?.index ?? -1) + 1) * columns),
  top: rows[0]?.start ?? 0,
});

/** Leading cells come first, then items, each keyed by its item. */
const cellAt = <T extends { id: string }>(
  cell: number,
  leading: ReactNode[],
  items: T[],
  renderItem: (item: T, index: number) => ReactNode,
) => {
  const index = cell - leading.length;
  return index < 0
    ? { key: `leading-${cell}`, node: leading[cell] }
    : { key: items[index]!.id, node: renderItem(items[index]!, index) };
};

/**
 * Only the rows near the screen are mounted. Rows scroll with the workspace
 * page, and a grid row holds as many cards as fit across.
 */
function VirtualRows<T extends { id: string }>({
  items,
  grid,
  tiles,
  leading,
  renderItem,
  browse,
}: {
  items: T[];
  grid: boolean;
  tiles: boolean;
  leading: ReactNode[];
  renderItem: (item: T, index: number) => ReactNode;
  browse?: (id: string) => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [scroller, setScroller] = useState<HTMLElement | null>(null);
  const [offset, setOffset] = useState(0);
  const [width, setWidth] = useState(800);
  const mobile = useMediaQuery("(width < 48rem)");
  const columns = columnsFor(width, grid, tiles);
  // Leading cells (a new-folder row, files still uploading) come first, and
  // are mounted only near the screen like items, however many there are.
  const leadingCells = leading.length;
  const cells = leadingCells + items.length;
  const gap = grid ? GAP : 1;
  const virtualizer = useVirtualizer({
    count: Math.ceil(cells / columns),
    getScrollElement: () => scroller,
    estimateSize: () => rowHeight(width, columns, grid, tiles, mobile) + gap,
    measureElement: (element) => element.getBoundingClientRect().height + gap,
    overscan: 6,
    scrollMargin: offset,
  });

  useLayoutEffect(() => {
    const element = ref.current;
    const main = element?.closest<HTMLElement>("main[data-workspace-content]");
    if (!element || !main) return;
    setScroller(main);
    const measure = () => {
      setWidth(element.getBoundingClientRect().width);
      setOffset(
        element.getBoundingClientRect().top -
          main.getBoundingClientRect().top +
          main.scrollTop,
      );
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  useEffect(
    () => virtualizer.measure(),
    [virtualizer, width, grid, tiles, mobile],
  );

  const mounted = mountedCells(virtualizer.getVirtualItems(), columns, cells);
  const lastItem = items[mounted.last - leadingCells - 1];
  useEffect(() => {
    if (lastItem) browse?.(lastItem.id);
  }, [lastItem, browse]);

  // Keyboard moves to an item that is not mounted yet scroll it into view.
  useEffect(() => {
    const list = ref.current?.closest("[data-file-list]");
    const focus = (event: Event) => {
      const index = items.findIndex(
        (item) => item.id === (event as CustomEvent<string>).detail,
      );
      if (index === -1) return;
      browse?.(items[index]!.id);
      virtualizer.scrollToIndex(Math.floor((index + leadingCells) / columns), {
        align: "auto",
      });
    };
    list?.addEventListener("staaash:list-focus", focus);
    return () => list?.removeEventListener("staaash:list-focus", focus);
  }, [items, columns, leadingCells, browse, virtualizer]);

  return (
    <div
      ref={ref}
      className="relative"
      style={{ height: virtualizer.getTotalSize() }}
    >
      {/* Every mounted cell sits in one grid, keyed by its item. A change
          above an item then moves it instead of mounting it again, which
          would close its open menu and drop its focus. */}
      <div
        className="grid"
        style={{
          position: "absolute",
          insetInline: 0,
          gap,
          top: mounted.top - offset,
          gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))`,
        }}
      >
        {Array.from({ length: mounted.last - mounted.first }, (_, slot) => {
          const cell = mounted.first + slot;
          const { key, node } = cellAt(cell, leading, items, renderItem);
          return (
            <div
              className="grid"
              data-index={Math.floor(cell / columns)}
              key={key}
              // A grid row is as tall as its tallest cell, so the first
              // cell's height measures the whole row. A new callback each
              // render registers a cell again after a change above moves it
              // to another row without mounting it.
              ref={
                cell % columns === 0
                  ? (element) => virtualizer.measureElement(element)
                  : undefined
              }
            >
              {node}
            </div>
          );
        })}
      </div>
    </div>
  );
}

export function VirtualSection<T extends { id: string }>({
  items,
  label,
  view,
  tiles,
  leading,
  renderItem,
  virtual,
  browse,
}: {
  virtual: boolean;
  items: T[];
  label: string;
  view: "list" | "grid";
  tiles: boolean;
  leading: ReactNode[];
  renderItem: (item: T, index: number) => ReactNode;
  browse?: (id: string) => void;
}) {
  return (
    <div className="grid" role="rowgroup">
      {label ? (
        <div className="px-1.5 pt-4 pb-1.5 text-meta font-semibold" role="row">
          <span role="columnheader">{label}</span>
        </div>
      ) : null}
      <div className={view === "grid" ? "grid gap-2 pt-2" : "grid gap-px pt-1"}>
        {virtual && items.length + leading.length > 0 ? (
          <VirtualRows
            browse={browse}
            grid={view === "grid"}
            items={items}
            leading={leading}
            renderItem={renderItem}
            tiles={tiles}
          />
        ) : (
          <div className={layoutFor(view === "grid", tiles)}>
            {leading}
            {items.map(renderItem)}
          </div>
        )}
      </div>
    </div>
  );
}
