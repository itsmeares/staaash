import { randomClientId } from "@/lib/client-id";
import type {
  BatchMoveItem,
  BatchMoveOperationResponse,
  BatchMoveResponse,
} from "@/server/files/types";
import { api, ApiError, read } from "@/lib/api";

export const getMoveItemsForInteraction = ({
  allItems,
  selectedIds,
  target,
}: {
  allItems: BatchMoveItem[];
  selectedIds: ReadonlySet<string>;
  target: BatchMoveItem;
}): BatchMoveItem[] =>
  selectedIds.has(target.id) && selectedIds.size > 1
    ? allItems.filter((item) => selectedIds.has(item.id))
    : [target];

export const getStorageMutationItemIds = ({
  childFolders,
  files,
}: {
  childFolders: ReadonlyArray<{
    id: string;
    storageMutation?: unknown | null;
  }>;
  files: ReadonlyArray<{
    id: string;
    storageMutation?: unknown | null;
  }>;
}) =>
  new Set(
    [...childFolders, ...files]
      .filter((item) => item.storageMutation)
      .map((item) => item.id),
  );

export const reconcileCutItems = <T extends { id: string }>({
  currentItems,
  attemptedItems,
  failedIds,
}: {
  currentItems: readonly T[];
  attemptedItems: ReadonlyArray<{ id: string }>;
  failedIds: ReadonlySet<string>;
}) => {
  const attemptedIds = new Set(attemptedItems.map((item) => item.id));
  return currentItems.filter(
    (item) => !attemptedIds.has(item.id) || failedIds.has(item.id),
  );
};

export const getOptimisticSourceMoveIds = ({
  results,
  initiallyListedIds,
}: {
  results: BatchMoveResponse["results"];
  initiallyListedIds: ReadonlySet<string>;
}) =>
  new Set(
    results
      .filter(
        (result) =>
          result.status === "moved" && initiallyListedIds.has(result.id),
      )
      .map((result) => result.id),
  );

export const getRetryableMoveItems = (
  response: BatchMoveResponse,
): BatchMoveItem[] =>
  response.results
    .filter(
      (
        result,
      ): result is Extract<
        BatchMoveResponse["results"][number],
        { status: "failed" }
      > => result.status === "failed" && result.retryable === true,
    )
    .map(({ id, kind }) => ({ id, kind }));

export const buildBatchMoveFailureMessage = ({
  response,
  getItemName,
}: {
  response: BatchMoveResponse;
  getItemName: (item: BatchMoveItem) => string;
}) => {
  const detail = response.results
    .filter((result) => result.status === "failed")
    .map((failure) => `${getItemName(failure)}: ${failure.error}`)
    .join("; ");

  return `${response.movedCount} moved. ${response.failedCount} failed — ${detail}`;
};

export const isBatchMoveOperationResponse = (
  value: unknown,
): value is BatchMoveOperationResponse => {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const candidate = value as {
    operationId?: unknown;
    status?: unknown;
  };
  return (
    typeof candidate.operationId === "string" &&
    ["queued", "running", "succeeded", "recovery_required"].includes(
      candidate.status as string,
    )
  );
};

const POLL_MS = 1_000;
// Ten minutes; a move still running after that shows up after a refresh.
const MAX_POLLS = 600;

const isMoving = ({ status }: BatchMoveOperationResponse) =>
  status === "queued" || status === "running";

/** Asks for a move. The answer is how it ended, or that it is under way. */
export const requestMove = (
  json: {
    items: BatchMoveItem[];
    destinationFolderId: string;
    source: "direct" | "paste";
  },
  key: string,
): Promise<BatchMoveOperationResponse> =>
  read(
    api.api.files.move.$post({ json }, { headers: { "Idempotency-Key": key } }),
  );

/**
 * Follows a move until the server says how it ended. The move goes on without
 * this page, so a dropped poll is not a failure.
 */
export async function waitForMove(
  started: BatchMoveOperationResponse,
  { signal, maxPolls = Infinity }: { signal?: AbortSignal; maxPolls?: number },
) {
  let move = started;
  for (let polls = 0; isMoving(move) && !signal?.aborted; polls++) {
    if (polls >= maxPolls) {
      throw new Error("The move is taking long. Refresh to see where it is.");
    }
    // Most moves finish well under a second, so look early before slowing down.
    const waitMs = Math.min(POLL_MS, 250 * 2 ** polls);
    await new Promise((resolve) => setTimeout(resolve, waitMs));
    if (signal?.aborted) break;
    const { operationId } = move;
    try {
      move = await read(
        api.api.files.move[":mutationId"].$get(
          { param: { mutationId: operationId } },
          { init: { signal } },
        ),
      );
    } catch (error) {
      if (error instanceof ApiError && error.status === 404)
        return {
          operationId,
          status: "recovery_required" as const,
          error: "This move could not be tracked. Please check the file state.",
        };
    }
  }
  return move;
}

/**
 * Moves items and waits until the server finishes, for lists outside Files
 * (Recent, Favorites, Search, Home). Files tracks its own moves in place.
 */
export async function submitMove(
  items: BatchMoveItem[],
  destinationFolderId: string,
) {
  const done = await waitForMove(
    await requestMove(
      { items, destinationFolderId, source: "direct" },
      randomClientId(),
    ),
    { maxPolls: MAX_POLLS },
  );
  if (done.status === "recovery_required" || !done.response) {
    throw new Error(done.error ?? "This move could not finish.", {
      cause: done,
    });
  }
  return { ...done.response, operationId: done.operationId };
}

/** Copies items into a folder; a refusal throws the server's message. */
export const submitCopy = async (
  items: BatchMoveItem[],
  destinationFolderId: string,
) =>
  (
    await read(
      api.api.files.copy.$post({
        json: {
          items: items.map(({ id, kind }) => ({ id, kind })),
          destinationFolderId,
        },
      }),
    )
  ).copies;
