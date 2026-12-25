import { useEffect } from "react";

import { subscribeLive } from "@/lib/live-events";
import { LIST_REFRESH_EVENT, useRefresh } from "@/lib/use-refresh";

// A desktop sync of a thousand files reloads the page once a second, not a
// thousand times.
const MIN_GAP_MS = 1000;
// Your own change also sends a notice. This leaves the page time to start the
// reload it does anyway.
const OWN_REFRESH_MS = 300;

let holds = 0;
let waiting = false;
let flush: (() => void) | null = null;

/**
 * Holds live reloads while a file is open in the viewer: a reload gives the
 * open file a new address, which would restart the text editor. The one
 * reload that waited runs when the last hold is released.
 */
export function holdLiveRefresh() {
  holds++;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    holds--;
    if (holds === 0 && waiting) {
      waiting = false;
      flush?.();
    }
  };
}

/** Reloads what the page shows when your files change somewhere else. */
export function useLiveRefresh() {
  const refresh = useRefresh();
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    let last = 0;
    const run = () => {
      if (holds > 0) return void (waiting = true);
      last = Date.now();
      void refresh();
    };
    flush = run;
    const unsubscribe = subscribeLive("changes", () => {
      if (timer) return;
      timer = setTimeout(
        () => {
          timer = null;
          run();
        },
        Math.max(OWN_REFRESH_MS, last + MIN_GAP_MS - Date.now()),
      );
    });
    // Any reload reads after the notice that set this timer, so it covers it.
    // A later notice sets a new one: it may be somebody else's change.
    const covered = () => {
      if (timer) clearTimeout(timer);
      timer = null;
    };
    window.addEventListener(LIST_REFRESH_EVENT, covered);
    return () => {
      unsubscribe();
      window.removeEventListener(LIST_REFRESH_EVENT, covered);
      covered();
      if (flush === run) flush = null;
    };
  }, [refresh]);
}
