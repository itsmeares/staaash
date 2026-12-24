import { appPath } from "@/lib/app-path";

const MAX_CHECK_DELAY_MS = 5_000;

let down = false;
const listeners = new Set<() => void>();

const setDown = (next: boolean) => {
  if (down === next) return;
  down = next;
  for (const listener of listeners) listener();
};

export const isConnectionDown = () => down;

export const onConnectionChange = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};

/** Tells a lost connection apart from a server that refuses one request. */
export const serverAnswers = async () => {
  if (navigator.onLine === false) return false;
  try {
    const response = await fetch(appPath("/api/health/live"), {
      cache: "no-store",
      signal: AbortSignal.timeout(5_000),
    });
    return response.ok;
  } catch {
    return false;
  }
};

const pause = (ms: number) =>
  new Promise<void>((resolve) => {
    const done = () => {
      clearTimeout(timer);
      window.removeEventListener("online", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    window.addEventListener("online", done);
  });

let waiting: Promise<void> | null = null;

/** Resolves once the server answers again. Every upload shares one check. */
export const waitForServer = () =>
  (waiting ??= (async () => {
    setDown(true);
    for (let delay = 1_000; !(await serverAnswers()); delay *= 2) {
      await pause(Math.min(delay, MAX_CHECK_DELAY_MS));
    }
    waiting = null;
    setDown(false);
  })());

if (typeof window !== "undefined") {
  window.addEventListener("offline", () => void waitForServer());
}
