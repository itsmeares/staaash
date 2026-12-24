import { useEffect, useRef, useState } from "react";
import { toast } from "@staaash/ui/components/toast";

import { randomClientId } from "@/lib/client-id";
import {
  pollArchiveStatus,
  type ArchiveProgress,
} from "@/lib/transfers/archive-poll";
import { startValidatedDownload } from "@/lib/transfers/download";
import {
  fetchWithRetry,
  readResponseError,
} from "@/lib/transfers/request-queue";

/** A folder or selection being packed for download. */
export type ZipDownload = ArchiveProgress & {
  key: string;
  archiveId?: string;
  started: boolean;
};

// The zips being packed, so a reload carries on with them.
const PACKING_KEY = "staaash:active-download";

const readPacking = (): string[] => {
  try {
    const saved = JSON.parse(localStorage.getItem(PACKING_KEY) ?? "[]");
    // Older versions kept one zip at a time.
    return Array.isArray(saved) ? saved : [saved.archiveId].filter(Boolean);
  } catch {
    return [];
  }
};

const writePacking = (ids: string[]) =>
  ids.length
    ? localStorage.setItem(PACKING_KEY, JSON.stringify(ids))
    : localStorage.removeItem(PACKING_KEY);

/** True for the one tab that gets to download this zip. */
const claim = (archiveId: string) => {
  const packing = readPacking();
  writePacking(packing.filter((id) => id !== archiveId));
  return packing.includes(archiveId);
};

export function useZipDownloads() {
  const [zips, setZips] = useState<ZipDownload[]>([]);
  const polls = useRef(new Map<string, AbortController>());

  const patch = (key: string, change: Partial<ZipDownload>) =>
    setZips((current) =>
      current.map((zip) => (zip.key === key ? { ...zip, ...change } : zip)),
    );
  const drop = (key: string) => {
    polls.current.delete(key);
    setZips((current) => current.filter((zip) => zip.key !== key));
  };
  // A failed zip leaves the list and stays as a toast until closed.
  const fail = (key: string, message: string) => {
    drop(key);
    toast.error(message);
  };

  const download = async (key: string, archiveId: string) => {
    polls.current.delete(key);
    try {
      await startValidatedDownload(
        `/api/files/archives/${archiveId}/download`,
        "Archive download failed",
      );
      patch(key, { started: true });
      setTimeout(() => drop(key), 3000);
    } catch (error) {
      fail(
        key,
        error instanceof Error ? error.message : "Archive download failed",
      );
    }
  };

  const follow = async (
    key: string,
    archiveId: string,
    signal: AbortSignal,
  ) => {
    const result = await pollArchiveStatus({
      archiveId,
      signal,
      onProcessing: (progress) => patch(key, progress),
    });
    if (!result) return;
    if (!claim(archiveId)) return drop(key);
    if (result.status === "ready") return download(key, archiveId);
    fail(key, result.message);
  };

  const add = (archiveId?: string) => {
    const key = randomClientId();
    const controller = new AbortController();
    polls.current.set(key, controller);
    setZips((current) => [...current, { key, archiveId, started: false }]);
    return { key, signal: controller.signal };
  };

  useEffect(() => {
    for (const archiveId of readPacking()) {
      const { key, signal } = add(archiveId);
      void follow(key, archiveId, signal);
    }
    const running = polls.current;
    return () => {
      for (const controller of running.values()) controller.abort();
      running.clear();
      setZips([]);
    };
    // Runs once: it picks up what an earlier visit left packing.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleDownload = async (ids: string[]) => {
    const { key, signal } = add();
    try {
      const response = await fetchWithRetry(
        "/api/files/archives",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ ids }),
        },
        { retries: 2, backoffMs: 500, signal },
      );
      if (!response.ok) {
        return fail(
          key,
          await readResponseError(response, "Failed to start download."),
        );
      }
      const { archiveId, status } = (await response.json()) as {
        archiveId: string;
        status: string;
      };
      if (status === "ready") return await download(key, archiveId);
      // The same selection again: its zip is already on the list.
      if (readPacking().includes(archiveId)) return drop(key);
      writePacking([...readPacking(), archiveId]);
      patch(key, { archiveId });
      await follow(key, archiveId, signal);
    } catch (error) {
      if (signal.aborted) return;
      fail(key, error instanceof Error ? error.message : "Download failed.");
    }
  };

  const dismissZip = (key: string) => {
    polls.current.get(key)?.abort();
    const archiveId = zips.find((zip) => zip.key === key)?.archiveId;
    if (archiveId) claim(archiveId);
    drop(key);
  };

  return {
    zips,
    handleDownload: (ids: string[]) => void handleDownload(ids),
    dismissZip,
  };
}
