import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent,
  type PointerEvent,
} from "react";

import {
  applyClick,
  applyTap,
  boxFromPoints,
  boxesIntersect,
  emptySelection,
  moveSelection,
  pruneSelection,
  type NavigationKey,
  type SelectionState,
} from "./list-model";

type RubberBand = {
  startX: number;
  startY: number;
  currentX: number;
  currentY: number;
};

const LONG_PRESS_MS = 420;
/** Controls and text fields keep their own mouse behavior. */
const BAND_BLOCKERS =
  "button, input, textarea, select, a, label, [role='button'], [contenteditable='true']";
const NAV_KEYS = new Set([
  "ArrowUp",
  "ArrowDown",
  "ArrowLeft",
  "ArrowRight",
  "Home",
  "End",
]);

const isTyping = (target: EventTarget) =>
  target instanceof HTMLElement &&
  (target.tagName === "INPUT" ||
    target.tagName === "TEXTAREA" ||
    target.isContentEditable);

/** Items per row, measured from the DOM so grids follow their own layout. */
const countColumns = (container: HTMLElement) => {
  const items = container.querySelectorAll<HTMLElement>("[data-list-item]");
  const top = items[0]?.offsetTop;
  let columns = 0;
  for (const item of items) {
    if (item.offsetTop !== top) break;
    columns += 1;
  }
  return Math.max(1, columns);
};

export type ListSelectionOptions = {
  /** Selectable ids in display order. */
  ids: readonly string[];
  onOpen: (id: string) => void;
  /** Touch layouts: tap opens, long press selects, taps then toggle. */
  coarse: boolean;
  loadAllIds?: () => Promise<string[]>;
  loadNextIds?: () => Promise<string[]>;
  onFind?: () => void;
  /** A drag that starts on an item selects too, for pages without moving. */
  bandOnItems?: boolean;
  /** Runs first; return true when the key was handled. */
  onKey?: (event: KeyboardEvent<HTMLElement>, selected: string[]) => boolean;
};

// The selection model keeps mouse, keyboard and touch in one state.
// fallow-ignore-next-line complexity
export function useListSelection({
  ids,
  onOpen,
  coarse,
  onKey,
  loadAllIds,
  loadNextIds,
  onFind,
  bandOnItems = false,
}: ListSelectionOptions) {
  const [state, setState] = useState<SelectionState>(emptySelection);
  const [rubberBand, setRubberBand] = useState<RubberBand | null>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const stateRef = useRef(state);
  stateRef.current = state;
  const idsRef = useRef(ids);
  idsRef.current = ids;
  const bandStart = useRef<{ x: number; y: number } | null>(null);
  /** What a drag with Ctrl or Shift held adds to. */
  const bandKept = useRef<string[]>([]);
  const didBand = useRef(false);
  const longPress = useRef<ReturnType<typeof setTimeout> | null>(null);
  const suppressClick = useRef(false);

  // Items can leave the list (trash, move, filters); drop them from the selection.
  const idsKey = ids.join("\n");
  useEffect(() => {
    setState((current) => pruneSelection(current, idsRef.current));
  }, [idsKey]);

  const select = useCallback((next: SelectionState) => {
    stateRef.current = next;
    setState(next);
  }, []);

  const reach = useCallback((id: string, focus: boolean) => {
    const container = listRef.current;
    let attempts = 0;
    const step = () => {
      container?.dispatchEvent(
        new CustomEvent("staaash:list-focus", { detail: id }),
      );

      const item = container?.querySelector<HTMLElement>(
        `[data-list-item="${CSS.escape(id)}"]`,
      );
      if (item && focus) item.focus({ preventScroll: false });
      else if (item) item.scrollIntoView({ block: "nearest" });
      else if (++attempts < 10) requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  }, []);
  const focusItem = useCallback((id: string) => reach(id, true), [reach]);
  /** Scrolls to an item without focusing it, so no focus ring shows. */
  const revealItem = useCallback((id: string) => reach(id, false), [reach]);

  const clear = useCallback(() => select(emptySelection), [select]);
  const selectOnly = useCallback(
    (id: string) => select({ selected: new Set([id]), last: id }),
    [select],
  );
  const selectAll = async () => {
    try {
      const all = loadAllIds ? await loadAllIds() : idsRef.current;
      select({ selected: new Set(all), last: all.at(-1) ?? null });
    } catch {
      /* The list owns the visible retry message. */
    }
  };

  const selectAllRef = useRef(selectAll);
  selectAllRef.current = selectAll;

  // Like Drive, Ctrl+A picks files even when focus is outside the list,
  // such as after opening a folder or clicking a sidebar link.
  useEffect(() => {
    const onKey = (event: globalThis.KeyboardEvent) => {
      const list = listRef.current;
      const pane = list?.closest("main");
      const target = event.target as HTMLElement;
      if (
        event.defaultPrevented ||
        !(event.ctrlKey || event.metaKey) ||
        event.key.toLowerCase() !== "a" ||
        !list ||
        !pane ||
        isTyping(target) ||
        target.closest(
          "[role='dialog'], [role='alertdialog'], [role='menu'], [role='listbox']",
        ) ||
        document.querySelector("[aria-modal='true']") ||
        // A page with several lists (Shared) has no single owner for the keys.
        pane.querySelectorAll("[data-file-list]").length !== 1
      ) {
        return;
      }
      event.preventDefault();
      void selectAllRef.current();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, []);

  const selectedIds = ids.filter((id) => state.selected.has(id));

  // ---- Rubber band, desktop only ----
  const keepForBand = (
    event: Pick<globalThis.MouseEvent, "shiftKey" | "ctrlKey" | "metaKey">,
  ) => {
    const adding = event.shiftKey || event.ctrlKey || event.metaKey;
    bandKept.current = adding ? [...stateRef.current.selected] : [];
    return adding;
  };
  const startBand = useCallback(
    (event: globalThis.MouseEvent, list: HTMLElement) => {
      event.preventDefault();
      // Keyboard keeps working after the press; the ring is for Tab users.
      list.focus({ preventScroll: true, focusVisible: false });
      const rect = list.getBoundingClientRect();
      bandStart.current = {
        x: event.clientX - rect.left,
        y: event.clientY - rect.top,
      };
      if (!keepForBand(event)) select(emptySelection);
    },
    [select],
  );

  // Like Finder and Drive, a band can start on any empty part of the page
  // around the list, not only inside the list's own box.
  useEffect(() => {
    if (coarse) return;
    const onDown = (event: globalThis.MouseEvent) => {
      // Read the list per press: some pages swap the list element.
      const list = listRef.current;
      const pane = list?.closest("main");
      const target = event.target as HTMLElement;
      if (event.button !== 0 || !list || !pane?.contains(target)) return;
      if (list.contains(target) || target.closest(BAND_BLOCKERS)) return;
      // A page with several lists (Shared) has no single owner for the gaps.
      if (pane.querySelectorAll("[data-file-list]").length !== 1) return;
      startBand(event, list);
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [coarse, startBand]);

  useEffect(() => {
    if (coarse) return;
    const onMove = (event: globalThis.MouseEvent) => {
      const start = bandStart.current;
      const container = listRef.current;
      if (!start || !container) return;
      const rect = container.getBoundingClientRect();
      const current = {
        x: event.clientX - rect.left,
        y: event.clientY - rect.top,
      };
      if (
        !didBand.current &&
        Math.hypot(current.x - start.x, current.y - start.y) < 4
      ) {
        return;
      }
      didBand.current = true;
      setRubberBand({
        startX: start.x,
        startY: start.y,
        currentX: current.x,
        currentY: current.y,
      });
      const band = boxFromPoints(start, current);
      const hits: string[] = [];
      container
        .querySelectorAll<HTMLElement>("[data-list-item]")
        .forEach((element) => {
          const id = element.dataset.listItem;
          if (!id || element.getAttribute("aria-disabled") === "true") return;
          const box = element.getBoundingClientRect();
          if (
            boxesIntersect(band, {
              left: box.left - rect.left,
              top: box.top - rect.top,
              right: box.right - rect.left,
              bottom: box.bottom - rect.top,
            })
          ) {
            hits.push(id);
          }
        });
      select({
        selected: new Set([...bandKept.current, ...hits]),
        last: hits.at(-1) ?? null,
      });
    };
    const onUp = () => {
      if (!bandStart.current) return;
      bandStart.current = null;
      setRubberBand(null);
      // The click that follows mouseup must not clear the band's selection.
      setTimeout(() => {
        didBand.current = false;
      }, 0);
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
    return () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
  }, [coarse, select]);

  useEffect(
    () => () => {
      if (longPress.current) clearTimeout(longPress.current);
    },
    [],
  );

  const cancelLongPress = () => {
    if (longPress.current) clearTimeout(longPress.current);
    longPress.current = null;
  };

  const listProps = {
    ref: listRef,
    tabIndex: 0,
    // Rubber band starts only on empty space, not on rows or controls.
    // fallow-ignore-next-line complexity
    onMouseDown: (event: MouseEvent<HTMLDivElement>) => {
      if (coarse || event.button !== 0) return;
      const target = event.target as HTMLElement;
      // Portaled menus bubble through React but are not inside the list.
      if (!event.currentTarget.contains(target)) return;
      if (
        bandOnItems &&
        target.closest("[data-list-item]") &&
        !target.closest(BAND_BLOCKERS)
      ) {
        // The press stays a click until the pointer moves.
        const rect = event.currentTarget.getBoundingClientRect();
        bandStart.current = {
          x: event.clientX - rect.left,
          y: event.clientY - rect.top,
        };
        keepForBand(event);
        return;
      }
      if (
        target.closest(`[data-list-item], [data-list-head], ${BAND_BLOCKERS}`)
      ) {
        return;
      }
      startBand(event.nativeEvent, event.currentTarget);
    },
    onClick: (event: MouseEvent<HTMLDivElement>) => {
      if (didBand.current) return;
      const target = event.target as HTMLElement;
      if (
        event.currentTarget.contains(target) &&
        !target.closest("[data-list-item]")
      ) {
        clear();
      }
    },
    // The list keyboard model: arrows, ranges, select all, open and escape.
    // fallow-ignore-next-line complexity
    onKeyDown: (event: KeyboardEvent<HTMLDivElement>) => {
      if (isTyping(event.target)) return;
      const current = stateRef.current;
      const selected = idsRef.current.filter((id) => current.selected.has(id));
      if (onKey?.(event, selected)) return;
      const ctrl = event.ctrlKey || event.metaKey;

      if (ctrl && event.key.toLowerCase() === "f" && onFind) {
        event.preventDefault();
        onFind();
      } else if (NAV_KEYS.has(event.key)) {
        event.preventDefault();
        const key = event.key as NavigationKey;
        const extend = event.shiftKey;
        const columns = listRef.current ? countColumns(listRef.current) : 1;
        const move = (ordered: readonly string[]) => {
          const next = moveSelection(current, key, ordered, {
            columns,
            extend,
          });
          select(next);
          if (next.last) focusItem(next.last);
        };
        const position = current.last
          ? idsRef.current.indexOf(current.last)
          : -1;
        const load =
          key === "End"
            ? loadAllIds
            : (key === "ArrowDown" || key === "ArrowRight") &&
                position >= idsRef.current.length - columns
              ? loadNextIds
              : undefined;
        if (load)
          void load()
            .then(move)
            .catch(() => {});
        else move(idsRef.current);
      } else if (ctrl && event.key.toLowerCase() === "a") {
        event.preventDefault();
        void selectAll();
      } else if (event.key === "Escape" && current.selected.size > 0) {
        event.preventDefault();
        clear();
      } else if (
        event.key === "Enter" &&
        selected.length === 1 &&
        // A focused control inside a row, like its Actions menu, owns Enter.
        !(event.target as HTMLElement).closest(
          "button, input, textarea, a[data-stop]",
        )
      ) {
        event.preventDefault();
        onOpen(selected[0]!);
      } else if (event.key === " ") {
        const item = (event.target as HTMLElement).closest<HTMLElement>(
          "[data-list-item]",
        );
        const id = item?.dataset.listItem ?? idsRef.current[0];
        if (!id) return;
        event.preventDefault();
        select(
          ctrl
            ? applyClick(
                current,
                id,
                { toggle: true, range: false },
                idsRef.current,
              )
            : { selected: new Set([id]), last: id },
        );
        requestAnimationFrame(() => focusItem(id));
      }
    },
  };

  const itemProps = (id: string, { disabled = false } = {}) => ({
    "data-list-item": id,
    "aria-selected": state.selected.has(id),
    "aria-disabled": disabled || undefined,
    tabIndex:
      state.last === id || (state.last === null && id === ids[0]) ? 0 : -1,
    // Plain, Ctrl/Cmd, Shift and touch clicks each select differently.
    // fallow-ignore-next-line complexity
    onClick: (event: MouseEvent<HTMLElement>) => {
      if (disabled) return;
      if (suppressClick.current) {
        suppressClick.current = false;
        event.preventDefault();
        return;
      }
      if (didBand.current) return;
      if (
        (event.target as HTMLElement).closest(
          "button, input, textarea, a[data-stop]",
        )
      )
        return;
      event.preventDefault();
      // The check mark toggles, like a ctrl click.
      const onCheck = Boolean(
        (event.target as HTMLElement).closest("[data-check]"),
      );
      if (coarse) {
        if (stateRef.current.selected.size > 0)
          select(applyTap(stateRef.current, id));
        else onOpen(id);
        return;
      }
      select(
        applyClick(
          stateRef.current,
          id,
          {
            toggle: onCheck || event.ctrlKey || event.metaKey,
            range: event.shiftKey,
          },
          idsRef.current,
        ),
      );
    },
    onDoubleClick: (event: MouseEvent<HTMLElement>) => {
      if (disabled || coarse) return;
      if ((event.target as HTMLElement).closest("button, input, textarea"))
        return;
      onOpen(id);
    },
    onContextMenu: (event: MouseEvent<HTMLElement>) => {
      // On touch a long press selects; the browser's own menu would cover it.
      if (coarse) event.preventDefault();
      if (disabled || coarse || stateRef.current.selected.has(id)) return;
      selectOnly(id);
    },
    onPointerDown: (event: PointerEvent<HTMLElement>) => {
      if (disabled || !coarse || event.pointerType === "mouse") return;
      if ((event.target as HTMLElement).closest("button, input, textarea, a"))
        return;
      cancelLongPress();
      suppressClick.current = false;
      longPress.current = setTimeout(() => {
        suppressClick.current = true;
        if (!stateRef.current.selected.has(id)) {
          select({
            selected: new Set([...stateRef.current.selected, id]),
            last: id,
          });
        }
      }, LONG_PRESS_MS);
    },
    onPointerUp: cancelLongPress,
    onPointerLeave: cancelLongPress,
    onPointerCancel: cancelLongPress,
  });

  return {
    selected: state.selected,
    selectedIds,
    last: state.last,
    rubberBand,
    listProps,
    itemProps,
    clear,
    selectAll,
    selectOnly,
    /** Replaces the selection, or derives it from the current one. */
    update: (
      next:
        | Iterable<string>
        | ((current: ReadonlySet<string>) => Iterable<string>),
    ) => {
      const set = new Set(
        typeof next === "function" ? next(stateRef.current.selected) : next,
      );
      const last = stateRef.current.last;
      select({
        selected: set,
        last: last && set.has(last) ? last : ([...set].at(-1) ?? null),
      });
    },
    /** The latest selection, for async callbacks. */
    getSelected: () => stateRef.current.selected,
    focusItem,
    revealItem,
  };
}

export type ListSelection = ReturnType<typeof useListSelection>;

/**
 * Selection over items rather than ids. A right-click acts on the whole
 * selection when the item is part of it, otherwise on that item alone.
 * Delete and Backspace hand the selection to `onDelete`.
 */
export function useItemSelection<T extends { id: string }>({
  items,
  coarse,
  onOpen,
  onDelete,
  loadAll,
  loadNext,
  onFind,
  bandOnItems,
}: {
  items: T[];
  coarse: boolean;
  onOpen?: (item: T) => void;
  onDelete?: (items: T[]) => void;
  loadAll?: () => Promise<T[]>;
  loadNext?: () => Promise<T[]>;
  onFind?: () => void;
  bandOnItems?: boolean;
}) {
  const selection = useListSelection({
    ids: items.map((item) => item.id),
    loadAllIds:
      loadAll && (async () => (await loadAll()).map((item) => item.id)),
    loadNextIds:
      loadNext && (async () => (await loadNext()).map((item) => item.id)),
    onFind,
    bandOnItems,
    coarse,
    onOpen: (id) => {
      const item = items.find((candidate) => candidate.id === id);
      if (item) onOpen?.(item);
    },
    onKey: (event, selected) => {
      if (event.key !== "Delete" && event.key !== "Backspace") return false;
      if (!onDelete || selected.length === 0) return false;
      event.preventDefault();
      const selectedIds = new Set(selected);
      onDelete(items.filter((item) => selectedIds.has(item.id)));
      selection.clear();
      return true;
    },
  });
  const selectedItems = items.filter((item) => selection.selected.has(item.id));
  const targetsFor = (item: T) =>
    selection.selected.has(item.id) && selectedItems.length > 1
      ? selectedItems
      : [item];
  return { selection, selectedItems, targetsFor };
}
