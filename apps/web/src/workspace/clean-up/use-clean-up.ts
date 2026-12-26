import {
  keepPreviousData,
  useQuery,
  useQueryClient,
  useSuspenseQuery,
} from "@tanstack/react-query";
import { useRef, useState } from "react";

import { confirmAction } from "@/components/confirm-dialog";
import { toast, toastManager } from "@staaash/ui/components/toast";

import { useWorkspaceItemActions } from "../use-workspace-item-actions";
import {
  filterWorkspaceItems,
  type WorkspaceItemFilterType,
} from "../workspace-item-helpers";
import {
  bigFilesQuery,
  copies,
  duplicatesQuery,
  saveKeepAll,
  toSets,
  type Copy,
  type CopySet,
  type Row,
} from "./data";

/** "kept" has the files whose copies all stay. */
type Show = "duplicates" | "kept" | "big";

/** In MB, counted the way the app writes sizes. */
export const SIZES = [
  { id: "0", label: "Any size", short: "All" },
  { id: "1", label: "1 MB and up", short: "1 MB+" },
  { id: "10", label: "10 MB and up", short: "10 MB+" },
  { id: "100", label: "100 MB and up", short: "100 MB+" },
];
const SIZE_KEY = "staaash:clean-up:size";

const isAtLeast = (size: number, minSize: string) =>
  size >= Number(minSize) * 1024 ** 2;

/**
 * The smallest size to list, remembered on this device. Until one is chosen,
 * a page with nothing of 1 MB starts on everything. That is settled when the
 * page opens, so cleaning up the big files doesn't bring the small ones in.
 */
function useMinSize(show: Show | undefined, sizes: () => number[]) {
  const [chosen, setChosen] = useState(() => {
    const stored = window.localStorage.getItem(SIZE_KEY);
    return SIZES.find((option) => option.id === stored)?.id;
  });
  const starts = useRef(new Map<Show | undefined, string>());
  if (!starts.current.has(show))
    starts.current.set(
      show,
      sizes().some((size) => isAtLeast(size, "1")) ? "1" : "0",
    );
  return [
    chosen ?? starts.current.get(show)!,
    (next: string) => {
      window.localStorage.setItem(SIZE_KEY, next);
      setChosen(next);
    },
  ] as const;
}

const without = (all: ReadonlySet<string>, gone: ReadonlySet<string>) =>
  new Set([...all].filter((id) => !gone.has(id)));

/** The front page has no filters, so without `show` everything counts. */
export function useCleanUp(show?: Show) {
  const actions = useWorkspaceItemActions();
  const queryClient = useQueryClient();
  const [type, setType] = useState<WorkspaceItemFilterType>("all");
  const [cleaned, setCleaned] = useState(false);
  /** Files whose copies are being checked before they go. */
  const [checking, setChecking] = useState<ReadonlySet<string>>(new Set());
  const { data: duplicates } = useSuspenseQuery(duplicatesQuery);
  const { data: big } = useQuery({
    ...bigFilesQuery(show === "big" ? type : "all"),
    placeholderData: keepPreviousData,
  });
  const [minSize, setMinSize] = useMinSize(show, () =>
    show === "big"
      ? (big ?? []).map((file) => file.sizeBytes ?? 0)
      : toSets(duplicates.groups, actions.trashedIds)
          .filter((set) => !set.kept)
          .map((set) => set.frees),
  );

  // By the size the list shows, so what says 1.2 MB is in "1 MB+".
  const matches = (items: Row[], size: number) =>
    !show ||
    (isAtLeast(size, minSize) && filterWorkspaceItems(items, type).length > 0);
  const all = toSets(duplicates.groups, actions.trashedIds);
  const kept = all.filter((set) => set.kept);
  const toReview = all.filter(
    (set) => !set.kept && !checking.has(set.checksum),
  );
  const sets =
    show === "kept"
      ? kept
      : toReview.filter((set) => matches(set.items, set.frees));
  const setById = new Map(
    all.flatMap((set) => set.items.map((item) => [item.id, set] as const)),
  );
  const files = (big ?? []).filter(
    (file) =>
      !actions.trashedIds.has(file.id) &&
      // Copies are on their own page, until all of them stay.
      (setById.get(file.id)?.kept ?? true) &&
      matches([file], file.sizeBytes ?? 0),
  );

  /**
   * Files can change somewhere else while this page is open. So what goes is
   * picked again from a fresh list, where a copy to keep is still there. Only
   * a copy that was going before that can go.
   */
  const trashCopies = async (
    from: CopySet[],
    pick: (set: CopySet) => Copy[],
  ) => {
    const files = new Set(from.map((set) => set.checksum));
    const agreed = new Set(from.flatMap(pick).map(({ id }) => id));
    setChecking((now) => new Set([...now, ...files]));
    try {
      // One that was already on its way may have read the files before a change.
      await queryClient.cancelQueries({ queryKey: duplicatesQuery.queryKey });
      const { groups } = await queryClient.fetchQuery({
        ...duplicatesQuery,
        staleTime: 0,
      });
      const going = toSets(groups, actions.trashedIds)
        .filter((set) => files.has(set.checksum))
        .map((set) => pick(set).filter((item) => agreed.has(item.id)))
        .filter((items) => items.length);
      const changed = files.size - going.length;
      if (changed)
        toast.info(
          changed === 1 ? "A file changed" : `${changed} files changed`,
          { description: "Their copies stay. Look at them again." },
        );
      if (going.length) {
        setCleaned(true);
        void actions.trash(
          going
            .flat()
            .map((item) => ({ ...item, ifRevision: item.storageRevision })),
          (left) => {
            const ids = new Set(left.map((item) => item.id));
            void trashCopies(
              from.filter((set) => set.items.some(({ id }) => ids.has(id))),
              (set) => pick(set).filter(({ id }) => ids.has(id)),
            );
          },
        );
      }
    } catch {
      toast.error("Couldn't check the copies", {
        description: "Nothing was trashed.",
        retry: () => void trashCopies(from, pick),
      });
    } finally {
      setChecking((now) => without(now, files));
    }
  };

  /** Asks first when no copy of a file would be left. */
  const trash = async (items: Parameters<typeof actions.trash>[0]) => {
    const ids = new Set(items.map((item) => item.id));
    const gone = all.filter((set) => set.items.every(({ id }) => ids.has(id)));
    if (
      gone.length &&
      !(await confirmAction({
        title:
          gone.length === 1
            ? `Trash every copy of ${gone[0]!.main.name}?`
            : `Trash every copy of ${gone.length} files?`,
        description: "No copy stays in your files.",
        confirmLabel: "Trash all",
        destructive: true,
      }))
    )
      return;
    setCleaned(true);
    await actions.trash(items);
  };

  /** Leaves these files out of the duplicates, or puts them back. */
  const keepAll = async (from: CopySet[], keep: boolean, undone = false) => {
    const files = new Set(from.map((set) => set.checksum));
    const mark = (on: boolean) =>
      queryClient.setQueryData(
        duplicatesQuery.queryKey,
        (now) =>
          now && {
            ...now,
            groups: now.groups.map((group) =>
              files.has(group.checksum) ? { ...group, kept: on } : group,
            ),
          },
      );
    const ids = from.flatMap((set) => set.items.map((item) => item.id));
    mark(keep);
    try {
      await saveKeepAll(ids, keep);
      // A list that was on its way before this may have brought them back.
      void queryClient.invalidateQueries({
        queryKey: duplicatesQuery.queryKey,
      });
    } catch {
      mark(!keep);
      toast.error("Couldn't save that", {
        retry: () => void keepAll(from, keep, undone),
      });
      return;
    }
    if (undone) return;
    toastManager.add({
      title: !keep
        ? "Back in Duplicates"
        : from.length === 1
          ? `Kept all ${copies(ids.length)}`
          : `Kept all copies of ${from.length} files`,
      actionProps: {
        children: "Undo",
        onClick: () => void keepAll(from, !keep, true),
      },
    });
  };

  return {
    actions: { ...actions, trash },
    setOf: (item: { id: string }) => setById.get(item.id),
    sets,
    kept,
    /** Files that are not copies, the biggest first. */
    files,
    /** There are more duplicates than the ones here. */
    more: duplicates.more,
    /** Also counts the ones the filters hide. */
    hasDuplicates: toReview.length > 0,
    /** Something was trashed on this visit. */
    cleaned,
    frees: sets.reduce((total, set) => total + set.frees, 0),
    trashExtras: (from: CopySet[]) =>
      void trashCopies(
        from.filter((set) => set.extras.length),
        // "Keep all" may have been chosen somewhere else by now.
        (set) => (set.kept ? [] : set.extras),
      ),
    keep: (set: CopySet, one: Copy) =>
      void trashCopies([set], ({ items }) =>
        items.some((item) => item.id === one.id)
          ? items.filter((item) => item.id !== one.id)
          : [],
      ),
    keepAll: (from: CopySet[], keep: boolean) => void keepAll(from, keep),
    filters: { minSize, setMinSize, type, setType },
  };
}
export type CleanUp = ReturnType<typeof useCleanUp>;
