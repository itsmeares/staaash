import { X } from "lucide-react";
import { useEffect, useState } from "react";

import type {
  BrowserDownload,
  DesktopDownloads,
} from "@staaash/config/desktop-downloads";
import { Button } from "@staaash/ui/components/button";
import { toast } from "@staaash/ui/components/toast";
import { ItemIcon } from "@/components/file-list/file-list";
import { MiddleName } from "@/components/file-list/middle-name";
import { formatBytes } from "@/lib/format-bytes";

import { percentOf, Row, RowIcon } from "./transfer-rows";
import { ProgressRing } from "./upload-thumb";

declare global {
  interface Window {
    staaashDownloads?: DesktopDownloads;
  }
}

export const summarizeDownloads = (downloads: BrowserDownload[]) => {
  const active = downloads.filter(isActive);
  const completed = downloads.filter(
    (download) => download.state === "completed",
  );
  const failed = downloads.filter((download) => download.state === "failed");
  const cancelled = downloads.filter(
    (download) => download.state === "cancelled",
  );
  const total = active.reduce(
    (sum, download) => sum + (download.totalBytes ?? 0),
    0,
  );
  const received = active.reduce(
    (sum, download) => sum + download.receivedBytes,
    0,
  );
  const percent =
    active.length > 0 &&
    active.every((download) => download.totalBytes !== null) &&
    total > 0
      ? Math.min(100, Math.round((received / total) * 100))
      : null;
  return { active, completed, failed, cancelled, percent };
};

export function useDesktopDownloads() {
  const api =
    typeof window === "undefined" ? undefined : window.staaashDownloads;
  const [downloads, setDownloads] = useState<BrowserDownload[]>([]);
  useEffect(() => {
    if (!api) return;
    let changed = false;
    let disposed = false;
    const unsubscribe = api.onState((next) => {
      changed = true;
      setDownloads(next);
    });
    void api
      .getState()
      .then((initial) => {
        if (disposed || changed) return;
        setDownloads(initial);
      })
      .catch(() => {
        if (!disposed)
          toast.error(
            "Could not read desktop downloads. Reopen the drive to try again.",
          );
      });
    return () => {
      disposed = true;
      unsubscribe();
    };
  }, [api]);
  return { api, downloads };
}

export const downloadAction = async (
  result: Promise<{ error: string | null }>,
) => {
  try {
    const { error } = await result;
    if (error) toast.error(error);
  } catch {
    toast.error(
      "Could not update that download. Reopen the drive to try again.",
    );
  }
};

export const downloadNote = (download: BrowserDownload) => {
  switch (download.state) {
    case "selecting":
      return "Choose where to save";
    case "completed":
      return `Completed, ${formatBytes(download.receivedBytes)}`;
    case "cancelled":
      return "Cancelled";
    case "failed":
      return "Download failed. Try again from the drive.";
    case "interrupted":
      return "Download interrupted";
    default:
      return download.totalBytes === null
        ? `${formatBytes(download.receivedBytes)} downloaded`
        : `${formatBytes(download.receivedBytes)} of ${formatBytes(download.totalBytes)}`;
  }
};

const isActive = (download: BrowserDownload) =>
  ["selecting", "downloading", "interrupted"].includes(download.state);

/** Open folder once it is saved, or Resume when it stopped on the way. */
export function DownloadButton({
  download,
  api,
}: {
  download: BrowserDownload;
  api: DesktopDownloads;
}) {
  if (download.state === "completed") {
    return (
      <Button
        size="xs"
        variant="outline"
        onClick={() => void downloadAction(api.reveal(download.id))}
      >
        Open folder
      </Button>
    );
  }
  return download.state === "interrupted" && download.canResume ? (
    <Button
      size="xs"
      variant="outline"
      onClick={() => void downloadAction(api.resume(download.id))}
    >
      Resume
    </Button>
  ) : null;
}

/** A file the desktop app saves to this computer. */
export function DownloadRow({
  download,
  api,
}: {
  download: BrowserDownload;
  api: DesktopDownloads;
}) {
  const active = isActive(download);
  return (
    <Row
      icon={
        <RowIcon>
          <ItemIcon
            item={{
              kind: "file",
              name: download.name,
              mimeType: download.mimeType,
            }}
          />
        </RowIcon>
      }
      note={
        <span role={active ? undefined : "status"}>
          {downloadNote(download)}
        </span>
      }
      title={<MiddleName className="text-body" name={download.name} />}
    >
      {download.state === "downloading" && download.totalBytes ? (
        <span
          aria-label={`${download.name} download`}
          aria-valuemax={100}
          aria-valuemin={0}
          aria-valuenow={percentOf(download.receivedBytes, download.totalBytes)}
          role="progressbar"
        >
          <ProgressRing
            value={percentOf(download.receivedBytes, download.totalBytes)}
          />
        </span>
      ) : null}
      <DownloadButton api={api} download={download} />
      {active ? (
        <Button
          aria-label={`Cancel ${download.name}`}
          size="icon-xs"
          variant="ghost-muted"
          onClick={() => void downloadAction(api.cancel(download.id))}
        >
          <X aria-hidden />
        </Button>
      ) : null}
    </Row>
  );
}
