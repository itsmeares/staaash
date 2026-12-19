import { useEffect, useRef, useState } from "react";

import { api, ApiError, read } from "@/lib/api";
import { liveCursor, subscribeLive } from "@/lib/live-events";

/**
 * Whether the open file got newer content somewhere else than `revision`,
 * the one on screen. On each live change it reads the change log after the
 * last position it read. While `paused`, as during the page's own save, it
 * waits, so the save's own change is checked against the saved revision.
 */
export function useFileChanged({
  fileId,
  revision,
  paused = false,
  enabled = true,
}: {
  fileId: string;
  revision: number | null;
  paused?: boolean;
  enabled?: boolean;
}) {
  const [changed, setChanged] = useState(false);
  const latest = useRef({ revision, paused });
  latest.current = { revision, paused };
  const check = useRef<(() => Promise<void>) | null>(null);
  const waiting = useRef(false);

  // New content on screen, as after a reload or a save, settles the notice.
  useEffect(() => setChanged(false), [fileId, revision]);

  useEffect(() => {
    if (!enabled) return;
    let alive = true;
    let running = false;
    let after = liveCursor();
    const run = async () => {
      if (latest.current.paused || running)
        return void (waiting.current = true);
      waiting.current = false;
      if (after === null) return;
      running = true;
      try {
        let more = true;
        while (more && alive) {
          const position: string = after;
          const page = await read(
            api.api.sync.changes.$get({
              query: { after: position, limit: "1000" },
            }),
          );
          after = page.cursor;
          more = page.hasMore;
          const shown = latest.current.revision;
          if (
            shown !== null &&
            page.changes.some(
              (change) =>
                change.itemType === "file" &&
                change.itemId === fileId &&
                change.storageRevision > shown,
            )
          )
            setChanged(true);
        }
      } catch (error) {
        // The log was trimmed past our position: start again from now.
        if (error instanceof ApiError && error.status === 410)
          after = liveCursor();
      } finally {
        running = false;
        if (waiting.current && alive) void run();
      }
    };
    check.current = run;
    const unsubscribe = subscribeLive("changes", (from) => {
      // Opened before the socket named a position: start where these began.
      after ??= from;
      void run();
    });
    return () => {
      alive = false;
      check.current = null;
      unsubscribe();
    };
  }, [fileId, enabled]);

  useEffect(() => {
    if (!paused && waiting.current) void check.current?.();
  }, [paused]);

  return changed;
}
