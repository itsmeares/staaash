import { useEffect } from "react";

import { subscribeLive } from "@/lib/live-events";
import { useRefresh } from "@/lib/use-refresh";

// A desktop sync of a thousand files reloads the page once a second, not a
// thousand times.
const MIN_GAP_MS = 1000;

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
        Math.max(0, last + MIN_GAP_MS - Date.now()),
      );
    });
    return () => {
      unsubscribe();
      if (timer) clearTimeout(timer);
      if (flush === run) flush = null;
    };
  }, [refresh]);
}
