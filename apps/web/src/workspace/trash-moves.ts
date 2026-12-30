import { useCallback, useRef, useState } from "react";

import { confirmAction } from "@/components/confirm-dialog";
import {
  followStorageOperation,
  forgetStorageMutationKey,
  isStorageOperation,
  StorageRequestError,
  storageOperationProgress,
  submitStorageMutationPost,
} from "@/src/storage-mutation-submit";
import { followFolderOperation } from "@/src/workspace/folder-operation";
import type {
  ClearTrashOperationResponse,
  FileMutationResult,
  FolderRestoreLocation,
} from "@/server/files/types";
import { plural } from "@/lib/plural";
import { toast, toastManager } from "@staaash/ui/components/toast";

type Item = {
  id: string;
  kind: "file" | "folder";
  name?: string;
  /** Trash it only if it is still at this revision. */
  ifRevision?: number;
};
type TrashAction = "trash" | "restore";

export const kindPath = (item: Pick<Item, "kind">) =>
  item.kind === "folder" ? "folders" : "files";

// Select all can hold a whole folder; a few requests at a time keeps the
// server and the browser responsive instead of opening one per item at once.
const TRASH_CONCURRENCY = 6;

/**
 * Why an item did not move:
 * - `busy`: refused before it started; another storage change holds the account.
 * - `finishing`: the server took it and is still finishing it.
 * - `recovery`: storage recovery has to look at it first.
 * - `refused`: the server said no, with a reason.
 * - `unknown`: the server could not confirm either way, so it may or may
 *   not have moved.
 */
type FailureReason = "busy" | "finishing" | "recovery" | "refused" | "unknown";
type Failure = { item: Item; reason: FailureReason; message: string };

/** The server is sure that nothing changed. */
const NOTHING_CHANGED = new Set([
  "STORAGE_MUTATION_ABORTED",
  "STORAGE_ITEM_IN_USE",
  "UPLOAD_STORAGE_CAPACITY_EXCEEDED",
]);

/** `kind` is the journal mutation this request starts, such as `file_trash`. */
const reasonOf = (error: unknown, kind: string): FailureReason => {
  if (!(error instanceof StorageRequestError)) return "unknown";
  if (error.code === "STORAGE_ADMISSION_BUSY") return "busy";
  if (error.code === "STORAGE_RECOVERY_REQUIRED") return "recovery";
  if (
    error.code === "STORAGE_MUTATION_RECOVERING" ||
    error.code === "STORAGE_MUTATION_IN_PROGRESS"
  ) {
    // Only the same change already under way is still finishing, and
    // another change holding the item turned this request away. Without a
    // named change the server could not tell, so the outcome is open.
    if (!error.mutationKind) return "unknown";
    return error.mutationKind === kind ? "finishing" : "busy";
  }
  return error.status < 500 || NOTHING_CHANGED.has(error.code ?? "")
    ? "refused"
    : "unknown";
};

const keyOf = (item: Item, of: TrashAction) => `${of}:${item.kind}:${item.id}`;

// A large folder answers 202 and moves in the background.
async function moveOne(
  item: Item,
  action: TrashAction,
): Promise<FolderRestoreLocation | undefined> {
  const only =
    action === "trash" && item.ifRevision !== undefined
      ? `?ifRevision=${item.ifRevision}`
      : "";
  const submit = () =>
    submitStorageMutationPost({
      action: `/api/files/${kindPath(item)}/${item.id}/${action}${only}`,
      logicalAction: keyOf(item, action),
      headers: item.kind === "folder" ? { Prefer: "respond-async" } : undefined,
    });
  if (item.kind === "file") {
    return ((await submit()) as FileMutationResult | null)?.restoredTo;
  }
  const name = item.name ?? "folder";
  const result = await followFolderOperation(
    submit,
    action === "trash" ? `Moving ${name} to trash` : `Restoring ${name}`,
  );
  return result?.restoredTo;
}

/** Moves items into or out of trash, and says which did not and why. */
async function moveTrash(items: Item[], action: TrashAction) {
  const moved = new Map<Item, FolderRestoreLocation | undefined>();
  const failed: Failure[] = [];
  let next = 0;
  const work = async () => {
    while (next < items.length) {
      const item = items[next++]!;
      try {
        moved.set(item, await moveOne(item, action));
        // The item changed state, so an older attempt to move it the other
        // way must not replay as done.
        forgetStorageMutationKey(
          keyOf(item, action === "trash" ? "restore" : "trash"),
        );
      } catch (error) {
        const reason = reasonOf(error, `${item.kind}_${action}`);
        if (reason !== "unknown" && reason !== "finishing")
          forgetStorageMutationKey(keyOf(item, action));
        failed.push({
          item,
          reason,
          message: error instanceof Error ? error.message : "",
        });
      }
    }
  };
  await Promise.all(Array.from({ length: TRASH_CONCURRENCY }, work));
  return {
    moved: items.filter((item) => moved.has(item)),
    /** Where items went whose own folder is gone. */
    elsewhere: [...moved.values()].flatMap((place) =>
      place && place.kind !== "original-parent" ? [place.pathLabel] : [],
    ),
    failed,
  };
}

const NAMED = 3;
const list = new Intl.ListFormat("en", { type: "conjunction" });

/** "Taxes", "Taxes and Photos", or "Taxes, Photos, Notes, and 4 more". */
const nameItems = (items: Item[]) => {
  const names = items.flatMap((item) => (item.name ? [item.name] : []));
  if (names.length < items.length) {
    return plural(items.length, "item");
  }
  return list.format(
    names.length > NAMED + 1
      ? [...names.slice(0, NAMED), `${names.length - NAMED} more`]
      : names,
  );
};

const verbs = {
  trash: { doing: "move", to: " to trash", still: "still moving to trash" },
  restore: { doing: "restore", to: "", still: "still being restored" },
};

// The main trash and Locked's empty on their own, so each has its own run.
const emptying = new Set<string>();

const busyDescription = () =>
  emptying.size > 0
    ? "Trash is being emptied. Try again in a moment."
    : "Storage is busy with another change. Try again in a moment.";

const KEPT_SAFE = "Every file is kept safe.";

/** What each reason says, and whether Retry can help. */
const failureCopy: Record<
  FailureReason,
  (failed: Failure[]) => { info?: true; description?: string; retry?: true }
> = {
  busy: () => ({ description: busyDescription(), retry: true }),
  finishing: () => ({
    info: true,
    description: `It finishes on its own. ${KEPT_SAFE}`,
  }),
  recovery: () => ({
    description: `${KEPT_SAFE} Storage recovery has to check it first.`,
  }),
  refused: (failed) => {
    const messages = new Set(failed.map((failure) => failure.message));
    return {
      description: messages.size === 1 ? [...messages][0] : undefined,
      retry: true,
    };
  },
  unknown: () => ({
    description: "Staaash couldn't confirm it. Refresh to see where it is now.",
    retry: true,
  }),
};

/** One toast per reason, naming the items it is about. */
function reportFailures(
  failed: Failure[],
  action: TrashAction,
  retry?: (items: Item[]) => void,
) {
  const verb = verbs[action];
  for (const reason of Object.keys(failureCopy) as FailureReason[]) {
    const group = failed.filter((failure) => failure.reason === reason);
    if (group.length === 0) continue;
    const items = group.map((failure) => failure.item);
    const names = nameItems(items);
    const copy = failureCopy[reason](group);
    if (copy.info) {
      const are = items.length === 1 ? "is" : "are";
      toast.info(`${names} ${are} ${verb.still}`, {
        description: copy.description,
      });
      continue;
    }
    toast.error(`Couldn't ${verb.doing} ${names}${verb.to}`, {
      description: copy.description,
      retry: copy.retry && retry ? () => retry(items) : undefined,
    });
  }
}

/**
 * Trash and restore act at once; this toast is the way back. Undo runs the
 * opposite move on the same items.
 */
function showUndo({
  items,
  done,
  elsewhere = [],
  onUndone,
}: {
  items: Item[];
  done: TrashAction;
  elsewhere?: string[];
  onUndone: () => void;
}) {
  if (items.length === 0) return;
  const what = plural(items.length, "item");
  const undo = done === "trash" ? "restore" : "trash";
  const [place] = elsewhere;
  const allElsewhere = elsewhere.length === items.length;
  toastManager.add({
    title:
      done === "trash"
        ? `Moved ${what} to trash`
        : `Restored ${what}${allElsewhere ? ` to ${place}` : ""}`,
    description:
      place && !allElsewhere
        ? `${elsewhere.length} of them went to ${place}, because ${elsewhere.length === 1 ? "its" : "their"} folder is gone.`
        : undefined,
    actionProps: {
      children: "Undo",
      onClick: () => {
        void moveTrash(items, undo).then(({ failed }) => {
          reportFailures(failed, undo);
          onUndone();
        });
      },
    },
  });
}

/**
 * Moves items into or out of trash from a list that does not hide them
 * first, says which did not move and why, and offers Undo.
 */
export async function moveWithUndo(
  items: Item[],
  action: TrashAction,
  refresh: () => void,
): Promise<Item[]> {
  const { moved, elsewhere, failed } = await moveTrash(items, action);
  reportFailures(
    failed,
    action,
    (left) => void moveWithUndo(left, action, refresh),
  );
  refresh();
  showUndo({ items: moved, done: action, elsewhere, onUndone: refresh });
  return moved;
}

/**
 * Moves items to trash at once: they leave the list before the server
 * answers, and come back only if they are still active. `hiddenIds` holds
 * the items the list should leave out.
 */
export function useMoveToTrash(refresh: () => void) {
  const [hiddenIds, setHiddenIds] = useState<ReadonlySet<string>>(new Set());
  // Moves the server is still finishing, or could not confirm. The next
  // listing decides whether they stay out of sight.
  const unsettled = useRef(new Set<string>());
  const show = (ids: string[]) =>
    setHiddenIds((current) => {
      const next = new Set(current);
      for (const id of ids) next.delete(id);
      return next;
    });

  const trash = async (
    items: Item[],
    retry: (left: Item[]) => void = (left) => void trash(left),
  ) => {
    if (items.length === 0) return;
    setHiddenIds((current) => new Set([...current, ...items.map((i) => i.id)]));
    const { moved, failed } = await moveTrash(items, "trash");
    const open = (failure: Failure) =>
      failure.reason === "finishing" || failure.reason === "unknown";
    for (const failure of failed.filter(open)) {
      unsettled.current.add(failure.item.id);
    }
    show(
      failed
        .filter((failure) => !open(failure))
        .map((failure) => failure.item.id),
    );
    reportFailures(failed, "trash", retry);
    if (moved.length > 0 || failed.some(open)) refresh();
    showUndo({
      items: moved,
      done: "trash",
      onUndone: () => {
        show(moved.map((item) => item.id));
        refresh();
      },
    });
  };

  const restore = async (items: Item[]) =>
    show(
      (await moveWithUndo(items, "restore", refresh)).map((item) => item.id),
    );

  /**
   * A list that shows the server's state of each item calls this with every
   * new listing: moved items have left it, and items still finishing are
   * left out by that state, so neither needs hiding any more.
   */
  const reconcile = useCallback((listed: ReadonlySet<string>) => {
    const settled = new Set(unsettled.current);
    unsettled.current.clear();
    setHiddenIds((current) => {
      const next = new Set(
        [...current].filter((id) => listed.has(id) && !settled.has(id)),
      );
      return next.size === current.size ? current : next;
    });
  }, []);

  return { hiddenIds, trash, restore, reconcile };
}

/**
 * Whether an item's own move to trash is still finishing on the server. The
 * active list leaves it out until it lands in trash or comes back. One that
 * needs recovery stays in sight so its state is clear.
 */
export const isLeavingForTrash = (
  mutation?: { kind: string; status: string } | null,
) =>
  !!mutation &&
  (mutation.kind === "file_trash" || mutation.kind === "folder_trash") &&
  mutation.status !== "recovery_required";

const EMPTY_TRASH_CONFIRM = {
  title: "Empty trash?",
  description: "Everything in it is deleted for good.",
  confirmLabel: "Empty trash",
  destructive: true,
};

/** The main trash, or Locked's own, which empties alone. */
const trashToEmpty = (locked: boolean) =>
  locked
    ? {
        key: "empty-locked-trash",
        action: "/api/locked/trash/clear",
        confirm: {
          ...EMPTY_TRASH_CONFIRM,
          title: "Empty Locked's trash?",
          description:
            "Everything in it is deleted for good. The main trash stays as it is.",
        },
      }
    : {
        key: "empty-trash",
        action: "/api/files/trash/clear",
        confirm: EMPTY_TRASH_CONFIRM,
      };

/**
 * Starts Empty trash in the background and follows it until it settles.
 * The worker keeps going if this page closes; the trash shows what is left.
 */
async function runEmptyTrash(
  onProgress: (operation: ClearTrashOperationResponse) => void,
  trash: ReturnType<typeof trashToEmpty>,
) {
  const started = await submitStorageMutationPost({
    action: trash.action,
    logicalAction: trash.key,
    headers: { Prefer: "respond-async" },
  });
  if (!isStorageOperation(started)) {
    throw new Error("Staaash lost track of it. Refresh to see what is left.");
  }
  const operation = await followStorageOperation(
    started as ClearTrashOperationResponse,
    `/api/files/trash/clear/${encodeURIComponent(started.operationId)}`,
    onProgress,
  );
  if (operation.status === "recovery_required") {
    throw new StorageRequestError(
      operation.error ?? "Empty trash could not finish.",
      503,
      "STORAGE_RECOVERY_REQUIRED",
      operation.operationId,
      "clear_trash",
    );
  }
  return operation;
}

/**
 * Empties trash after a confirm, with a toast that counts the items until
 * it is done. A second click while it runs does nothing; that toast already
 * shows it.
 */
export async function emptyTrash(
  refresh: () => unknown,
  { locked = false }: { locked?: boolean } = {},
) {
  const trash = trashToEmpty(locked);
  if (emptying.has(trash.key)) return;
  if (!(await confirmAction(trash.confirm))) return;
  const toastId = toastManager.add({
    title: "Emptying trash",
    type: "loading",
    timeout: 0,
  });
  emptying.add(trash.key);
  try {
    await runEmptyTrash(
      (operation) =>
        toastManager.update(toastId, {
          description: storageOperationProgress(operation),
        }),
      trash,
    );
    toastManager.update(toastId, {
      title: "Trash emptied",
      description: undefined,
      type: "success",
      timeout: 5_000,
    });
  } catch (error) {
    const reason = reasonOf(error, "clear_trash");
    if (reason !== "unknown" && reason !== "finishing")
      forgetStorageMutationKey(trash.key);
    toastManager.update(toastId, {
      title: "Trash could not be emptied",
      description:
        reason === "recovery"
          ? `${KEPT_SAFE} Storage recovery has to check it first.`
          : reason === "busy"
            ? "Storage is busy with another change. Try again in a moment."
            : error instanceof Error
              ? error.message
              : undefined,
      type: "error",
      timeout: 0,
    });
  } finally {
    emptying.delete(trash.key);
    await refresh();
  }
}
