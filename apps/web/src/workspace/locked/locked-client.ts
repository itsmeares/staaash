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
// A longer setTimeout fires at once.
const LONGEST_TIMER_MS = 2 ** 31 - 1;

const channel = () =>
  typeof BroadcastChannel === "undefined"
    ? null
    : new BroadcastChannel("staaash-locked");

type QueryClient = ReturnType<typeof useQueryClient>;

/** Hides Locked in this tab at once, even offline when the server can't say so. */
const showClosed = (queryClient: QueryClient) => {
  queryClient.setQueryData(
    lockedQuery.queryKey,
    (current) => current && { ...current, open: false, openUntil: null },
  );
  queryClient.removeQueries({ queryKey: [LOCKED_DATA] });
};

/** Hides what this tab loaded from Locked and asks the server again. */
const forget = (queryClient: QueryClient) => {
  showClosed(queryClient);
  return queryClient.invalidateQueries({ queryKey: lockedQuery.queryKey });
};

/** Closes Locked here and in this browser's other tabs. */
export const lockNow = async (queryClient: QueryClient) => {
  showClosed(queryClient);
  await read(locked.lock.$post()).catch(() => {});
  await forget(queryClient);
  const tabs = channel();
  tabs?.postMessage("lock");
  tabs?.close();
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
    .then(({ openUntil }) =>
      queryClient.setQueryData(lockedQuery.queryKey, (current) =>
        current && openUntil ? { ...current, openUntil } : current,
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
  const { data } = useQuery({ ...lockedQuery, enabled: false });
  const openUntil = data?.open ? data.openUntil : null;
  // Outlive the effect below, which runs again each time openUntil changes.
  const lastPing = useRef(0);
  // With this computer's clock ahead, the server can still say open after the
  // timer fired; waiting for a new close time stops a loop of closing.
  const firedFor = useRef<string | null>(null);

  useEffect(() => {
    const tabs = channel();
    const onMessage = (event: MessageEvent) =>
      void (event.data === "lock"
        ? forget(queryClient)
        : queryClient.invalidateQueries({ queryKey: lockedQuery.queryKey }));
    const onClosed = () => void forget(queryClient);
    tabs?.addEventListener("message", onMessage);
    window.addEventListener(LOCKED_CLOSED_EVENT, onClosed);
    return () => {
      tabs?.close();
      window.removeEventListener(LOCKED_CLOSED_EVENT, onClosed);
    };
  }, [queryClient]);

  useEffect(() => {
    if (!openUntil || openUntil === firedFor.current) return;
    const closeAt = window.setTimeout(
      () => {
        firedFor.current = openUntil;
        void forget(queryClient);
      },
      Math.min(new Date(openUntil).getTime() - Date.now(), LONGEST_TIMER_MS),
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
      window.clearTimeout(closeAt);
      window.removeEventListener("pointerdown", onActivity);
      window.removeEventListener("keydown", onActivity);
    };
  }, [openUntil, queryClient]);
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
