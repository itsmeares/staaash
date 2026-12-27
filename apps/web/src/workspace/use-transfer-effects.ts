import { useEffect, useState, useSyncExternalStore } from "react";

import {
  isConnectionDown,
  onConnectionChange,
} from "@/lib/transfers/connection";
import { TOUCH_SCREEN } from "@/lib/touch-screen";
import { uploadedWireBytes } from "@/lib/transfers/request-queue";
import { UploadRateTracker } from "@/lib/transfers/upload-progress";

export const useConnectionDown = () =>
  useSyncExternalStore(onConnectionChange, isConnectionDown, () => false);

/** Bytes a second over the last 5 seconds, new once a second. */
export function useUploadSpeed(running: boolean) {
  const [speed, setSpeed] = useState(0);
  useEffect(() => {
    if (!running) return;
    const tracker = new UploadRateTracker(uploadedWireBytes());
    const timer = setInterval(
      () => setSpeed(tracker.record(uploadedWireBytes())),
      1000,
    );
    return () => {
      clearInterval(timer);
      setSpeed(0);
    };
  }, [running]);
  return speed;
}

/** Asks before the page closes over files that are still being sent. */
export function useLeaveWarning(uploading: boolean) {
  useEffect(() => {
    if (!uploading) return;
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [uploading]);
}

/** Keeps a phone's screen on. Browsers allow it only over HTTPS. */
export function useAwakePhone(uploading: boolean) {
  useEffect(() => {
    if (!uploading || !window.matchMedia(TOUCH_SCREEN).matches) return;
    let lock: WakeLockSentinel | undefined;
    let over = false;
    // The browser drops the lock whenever the page is hidden.
    const hold = async () => {
      if (document.visibilityState !== "visible") return;
      const next = await navigator.wakeLock
        ?.request("screen")
        .catch(() => undefined);
      if (over) void next?.release();
      else lock = next;
    };
    void hold();
    document.addEventListener("visibilitychange", hold);
    return () => {
      over = true;
      document.removeEventListener("visibilitychange", hold);
      void lock?.release();
    };
  }, [uploading]);
}

/** Shows the progress in the browser tab, and puts the title back after. */
export function useTabTitle(title: string | null) {
  useEffect(() => {
    if (title === null) return;
    const before = document.title;
    document.title = title;
    return () => {
      document.title = before;
    };
  }, [title]);
}
