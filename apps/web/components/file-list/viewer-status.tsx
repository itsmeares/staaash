import { appPath } from "@/lib/app-path";
import {
  watchMediaPreviewStatus,
  type MediaPreviewStatus,
} from "@/lib/media-preview-status";
import { Download } from "lucide-react";
import { useEffect, useState, type ReactNode } from "react";

import { Button } from "@staaash/ui/components/button";
import { Spinner } from "@staaash/ui/components/spinner";

/** The status at `url` while `watching`, else null. */
export function usePreviewStatus(url: string, watching: boolean) {
  const [state, setState] = useState<{
    url: string;
    status: MediaPreviewStatus;
  } | null>(null);
  useEffect(() => {
    if (!watching) return;
    const stop = watchMediaPreviewStatus(
      url,
      ({ status }) => setState({ url, status }),
      // Access changed, so checks wait for the window to get focus again.
      (_message, stopped) => {
        if (stopped) setState({ url, status: "failed" });
      },
    );
    return () => {
      stop();
      // A status from before a pause is old news when watching resumes.
      setState(null);
    };
  }, [url, watching]);
  return watching && state?.url === url ? state.status : null;
}

export const isPreviewComing = (status: MediaPreviewStatus | null) =>
  status === null || status === "queued" || status === "processing";

/** A short line on the photo or video, like the viewer's own controls. */
export function ViewerChip({
  busy = true,
  children,
}: {
  busy?: boolean;
  children: ReactNode;
}) {
  return (
    <span className="inline-flex items-center gap-2 rounded-full bg-black/65 px-3 py-1.5 text-label text-white shadow-sm ring-1 ring-white/20">
      {busy ? <Spinner aria-hidden className="size-4" /> : null}
      {children}
    </span>
  );
}

/** The thumbnail, dimmed, while the full photo is made. */
export function PreparingPhoto({
  thumbnailUrl,
}: {
  thumbnailUrl?: string | null;
}) {
  return (
    <div
      aria-live="polite"
      className="relative flex size-full items-center justify-center"
    >
      {thumbnailUrl ? (
        <img
          alt=""
          className="max-h-full max-w-full object-contain opacity-60 blur-[2px] select-none"
          draggable={false}
          src={thumbnailUrl}
        />
      ) : null}
      <span className="absolute">
        <ViewerChip>Preparing preview</ViewerChip>
      </span>
    </div>
  );
}

/** What to do when the browser has nothing to show for this file. */
export function ViewerNotice({
  title,
  downloadHref,
  pictureUrl,
}: {
  title: string;
  /** The file's thumbnail, for a file that is only held back. */
  pictureUrl?: string | null;
  downloadHref?: string | null;
}) {
  return (
    <div className="grid max-w-sm justify-items-center gap-3 text-center">
      {pictureUrl ? (
        <img
          alt=""
          className="aspect-3/2 w-full rounded-xl object-cover"
          src={pictureUrl}
        />
      ) : null}
      <p className="m-0 text-body font-medium text-white">{title}</p>
      {downloadHref ? (
        <>
          <p className="m-0 text-label text-white/80">
            Download it to open it on your device.
          </p>
          <Button
            render={<a href={appPath(downloadHref)} />}
            size="sm"
            variant="media-close"
          >
            <Download aria-hidden />
            Download
          </Button>
        </>
      ) : null}
    </div>
  );
}
