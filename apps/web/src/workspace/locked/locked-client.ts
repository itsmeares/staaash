import { queryOptions, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef } from "react";

import { api, ApiError, LOCKED_CLOSED_EVENT, read } from "@/lib/api";

const locked = api.api.locked;

const readState = () => read(locked.$get());

/** Whether Locked has a PIN, is open in this browser, and until when. */
export const lockedQuery = queryOptions({
  queryKey: ["locked-state"],
  queryFn: readState,
  staleTime: 0,
});

export type LockedState = Awaited<ReturnType<typeof readState>>;

/** Every query that holds something from inside Locked starts with this. */
const LOCKED_DATA = "locked";

// A click or key press keeps Locked open; one ping a minute is enough.
const PING_EVERY_MS = 60_000;

const channel = () =>
  typeof BroadcastChannel === "undefined"
    ? null
    : new BroadcastChannel("staaash-locked");

type QueryClient = ReturnType<typeof useQueryClient>;

/** Hides Locked in this tab at once, even offline when the server can't say so. */
const showClosed = (queryClient: QueryClient) => {
  queryClient.setQueryData(
    lockedQuery.queryKey,
    (current) => current && { ...current, open: false, closesInMs: null },
  );
  queryClient.removeQueries({ queryKey: [LOCKED_DATA] });
};

/** Hides what this tab loaded from Locked and asks the server again. */
const forget = (queryClient: QueryClient) => {
  showClosed(queryClient);
  return queryClient.invalidateQueries({ queryKey: lockedQuery.queryKey });
};

/**
 * Tells the server Locked closed. Offline, it tries again once the browser
 * is back, so a Lock pressed on a train still closes it on the server.
 */
const sendLock = async () => {
  for (;;) {
    try {
      await read(locked.lock.$post());
      return true;
    } catch {
      if (navigator.onLine) return false;
    }
    await new Promise((resolve) =>
      window.addEventListener("online", resolve, { once: true }),
    );
  }
};

/**
 * Closes Locked here and in this browser's other tabs at once, before the
 * server hears of it, so a slow or offline request leaves nothing showing.
 */
export const lockNow = async (queryClient: QueryClient) => {
  showClosed(queryClient);
  const tabs = channel();
  tabs?.postMessage("lock");
  tabs?.close();
  // Until the server agrees, asking it would only hear "open".
  if (await sendLock()) {
    await queryClient.invalidateQueries({ queryKey: lockedQuery.queryKey });
  }
};

/** Tells the other tabs Locked opened, so they stop asking for the PIN. */
export const announceOpened = async (queryClient: QueryClient) => {
  await queryClient.invalidateQueries({ queryKey: lockedQuery.queryKey });
  const tabs = channel();
  tabs?.postMessage("open");
  tabs?.close();
};

/** Keeps Locked open, and moves this tab's close time with it. */
const ping = (queryClient: QueryClient) =>
  read(locked.touch.$post())
    .then(({ closesInMs }) =>
      queryClient.setQueryData(lockedQuery.queryKey, (current) =>
        current && closesInMs !== null ? { ...current, closesInMs } : current,
      ),
    )
    .catch(() => {});

export const isLockedError = (error: unknown) =>
  error instanceof ApiError && error.code === "LOCKED";

/** What every PIN field takes: digits, shown as dots. */
export const pinInputProps = {
  autoComplete: "off",
  inputMode: "numeric",
  maxLength: 32,
  type: "password",
} as const;

/** Why a PIN can't be used, or null when it can. */
export const pinProblem = (pin: string) => {
  if (!/^\d*$/.test(pin)) return "Use digits only.";
  return pin.length < 6 ? "Enter 6 or more digits." : null;
};

/** A text field's value; these forms have no file fields. */
export const formText = (data: FormData, name: string) => {
  const value = data.get(name);
  return typeof value === "string" ? value : "";
};

/**
 * Keeps this tab in step with Locked: activity anywhere in Staaash keeps it
 * open, it closes on time without a reload, and a Lock in one tab locks all.
 */
export function useLockedWatch() {
  const queryClient = useQueryClient();
  // Only reads what a Locked page already loaded; other pages never ask.
  const { data, dataUpdatedAt } = useQuery({ ...lockedQuery, enabled: false });
  // On this computer's clock, counted from when the server's answer came in.
  const closeAt =
    data?.open && data.closesInMs !== null
      ? dataUpdatedAt + data.closesInMs
      : null;
  // Outlives the effect below, which runs again each time closeAt moves.
  const lastPing = useRef(0);

  useEffect(() => {
    const tabs = channel();
    // A Lock from another tab only hides here: asking the server now could
    // beat that tab's request and hear "open".
    const onMessage = (event: MessageEvent) =>
      event.data === "lock"
        ? showClosed(queryClient)
        : void queryClient.invalidateQueries({
            queryKey: lockedQuery.queryKey,
          });
    const onClosed = () => void forget(queryClient);
    tabs?.addEventListener("message", onMessage);
    window.addEventListener(LOCKED_CLOSED_EVENT, onClosed);
    return () => {
      tabs?.close();
      window.removeEventListener(LOCKED_CLOSED_EVENT, onClosed);
    };
  }, [queryClient]);

  useEffect(() => {
    if (closeAt === null) return;
    const timer = window.setTimeout(
      () => void forget(queryClient),
      closeAt - Date.now(),
    );
    const onActivity = () => {
      const now = Date.now();
      if (now - lastPing.current < PING_EVERY_MS) return;
      lastPing.current = now;
      void ping(queryClient);
    };
    window.addEventListener("pointerdown", onActivity, { passive: true });
    window.addEventListener("keydown", onActivity);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("pointerdown", onActivity);
      window.removeEventListener("keydown", onActivity);
    };
  }, [closeAt, queryClient]);
}

const views = api.api.views;

export const lockedFilesQuery = (folderId: string) =>
  queryOptions({
    queryKey: [LOCKED_DATA, "files", folderId],
    queryFn: () => read(views.files[":folderId"].$get({ param: { folderId } })),
  });

export const lockedViewerQuery = (fileId: string) =>
  queryOptions({
    queryKey: [LOCKED_DATA, "viewer", fileId],
    queryFn: () => read(views.viewer[":fileId"].$get({ param: { fileId } })),
  });

export const lockedTrashQuery = queryOptions({
  queryKey: [LOCKED_DATA, "trash"],
  queryFn: () => read(views.trash.$post({ json: { query: {}, locked: true } })),
});

export const lockedSearchQuery = (q: string, page: number, pageSize: number) =>
  queryOptions({
    queryKey: [LOCKED_DATA, "search", q, page, pageSize],
    queryFn: () =>
      read(
        views.search.$get({
          query: {
            q,
            page: String(page),
            pageSize: String(pageSize),
            locked: "1",
          },
        }),
      ),
  });

/**
 * An upload into Locked is the person's own doing, so it keeps Locked open
 * until it finishes, as clicks do.
 */
export function useKeepLockedOpenWhileUploading(uploading: boolean) {
  const queryClient = useQueryClient();
  useEffect(() => {
    if (!uploading) return;
    const timer = window.setInterval(
      () => void ping(queryClient),
      PING_EVERY_MS,
    );
    return () => window.clearInterval(timer);
  }, [uploading, queryClient]);
}
