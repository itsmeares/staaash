import type { QueryClient } from "@tanstack/react-query";

import { confirmAction } from "@/components/confirm-dialog";
import { stopLockedSong } from "@/components/file-list/now-playing";
import type { BatchMoveItem } from "@/server/files/types";
import { dropDraft } from "@/src/text-drafts";
import { toastManager } from "@staaash/ui/components/toast";

import { submitMove } from "../files/files-move";
import { reportMoved, showMoveFailure } from "../files/move-notifications";
import { lockedQuery } from "./locked-client";

const itemsLabel = (count: number) =>
  count === 1 ? "1 item" : `${count} items`;

const moveNote = (count: number) =>
  count === 1
    ? "It will only show in Locked, behind your PIN. Its share links and favorites are removed."
    : "They will only show in Locked, behind your PIN. Their share links and favorites are removed.";

// Locked keeps no unsaved edits in this browser.
const dropDrafts = (items: BatchMoveItem[]) => {
  for (const item of items) if (item.kind === "file") void dropDraft(item.id);
};

const offerSetUp = async (setUp: () => void) => {
  const ok = await confirmAction({
    title: "Set up Locked first",
    description: "Pick a PIN for Locked, then try the move again.",
    confirmLabel: "Set up Locked",
  });
  if (ok) setUp();
};

/**
 * Moving in needs no PIN, only a PIN that exists and a yes. A name that is
 * taken in Locked gets " (1)", so nothing there is replaced.
 */
export async function moveToLocked(
  items: BatchMoveItem[],
  {
    queryClient,
    refresh,
    setUp,
  }: {
    queryClient: QueryClient;
    refresh: () => unknown;
    /** Opens Locked's setup when there is no PIN yet. */
    setUp: () => void;
  },
) {
  if (items.length === 0) return;
  try {
    const state = await queryClient.fetchQuery(lockedQuery);
    if (!state.rootId) return offerSetUp(setUp);
    const ok = await confirmAction({
      title: `Move ${itemsLabel(items.length)} to Locked?`,
      description: moveNote(items.length),
      confirmLabel: "Move to Locked",
    });
    if (!ok) return;
    // Before the move, which can finish on the server and still fail here.
    stopLockedSong(items);
    const moved = reportMoved(items, await submitMove(items, state.rootId));
    dropDrafts(moved);
    void refresh();
    if (moved.length > 0) {
      toastManager.add({
        title: `Moved ${itemsLabel(moved.length)} to Locked`,
        type: "success",
      });
    }
  } catch (caught) {
    showMoveFailure(
      caught instanceof Error ? caught : "Items could not be moved.",
    );
  }
}
