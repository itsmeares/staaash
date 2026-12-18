import { requestPlayableCopy } from "@/lib/media-preview-status";
import { useCallback, useEffect, useRef, useState } from "react";

import { usePreviewStatus, ViewerChip, ViewerNotice } from "./viewer-status";

type Attempt = "original" | "copy";

/** The copy's status, and `ask` to request one. `askNow` asks on mount. */
function usePlayableCopy(statusUrl: string, askNow: boolean) {
  const [asking, setAsking] = useState(askNow);
  const [refused, setRefused] = useState(false);
  const request = useRef<AbortController | null>(null);

  const send = useCallback(() => {
    const controller = new AbortController();
    request.current = controller;
    requestPlayableCopy(statusUrl, controller.signal)
      .catch(() => {
        if (!controller.signal.aborted) setRefused(true);
      })
      .finally(() => {
        if (!controller.signal.aborted) setAsking(false);
      });
  }, [statusUrl]);

  useEffect(() => {
    if (askNow) send();
    return () => {
      request.current?.abort();
      request.current = null;
    };
  }, [askNow, send]);

  const ask = () => {
    if (request.current) return;
    setAsking(true);
    send();
  };

  // Watching restarts once the request is answered, so a queued copy is
  // followed until it is ready.
  return { status: usePreviewStatus(statusUrl, !asking), refused, ask };
}

/** What shows while the copy is made, or when none can be. */
function NoPicture({
  coming,
  downloadHref,
}: {
  coming: boolean;
  downloadHref?: string | null;
}) {
  return coming ? (
    <span aria-live="polite">
      <ViewerChip>Making a playable copy</ViewerChip>
    </span>
  ) : (
    <ViewerNotice
      downloadHref={downloadHref}
      title="Your browser can't play this video"
    />
  );
}

/**
 * A video that asks the server for a playable copy when the browser cannot
 * show it. Only the browser knows: an HEVC phone video loads in Chromium on
 * Linux with sound and no picture. Give it a `key` per file.
 */
export function PlayableVideo({
  autoPlay = false,
  className,
  downloadHref,
  originalAllowed = true,
  src,
  statusUrl,
}: {
  autoPlay?: boolean;
  className: string;
  downloadHref?: string | null;
  /**
   * False when the server will not send the original for playing, like a
   * .mov on a share link. The copy is asked for straight away.
   */
  originalAllowed?: boolean;
  src: string;
  /** Where the copy's status is read and the copy asked for. */
  statusUrl: string;
}) {
  const [broken, setBroken] = useState<Attempt | null>(
    originalAllowed ? null : "original",
  );
  const { status, refused, ask } = usePlayableCopy(statusUrl, !originalAllowed);
  // The server answers with the copy once it is ready, at the same address.
  const attempt: Attempt = broken && status === "ready" ? "copy" : "original";
  const fail = () => {
    setBroken(attempt);
    if (attempt === "original") ask();
  };

  if (broken === attempt) {
    return (
      <NoPicture
        coming={attempt === "original" && !refused && status !== "failed"}
        downloadHref={downloadHref}
      />
    );
  }

  const shrinking =
    attempt === "original" && (status === "queued" || status === "processing");
  // Its own address keeps the browser from mixing cached parts of the
  // original into the copy.
  const copySrc = `${src}${src.includes("?") ? "&" : "?"}copy`;
  return (
    <>
      {shrinking ? (
        <span className="absolute top-2 z-10">
          <ViewerChip>Making a smaller copy</ViewerChip>
        </span>
      ) : null}
      <video
        autoPlay={autoPlay}
        className={className}
        controls
        key={attempt}
        playsInline
        preload="metadata"
        src={attempt === "copy" ? copySrc : src}
        onError={fail}
        // A picture the browser cannot decode loads with no error and a
        // width of 0.
        onLoadedMetadata={(event) => {
          if (event.currentTarget.videoWidth === 0) fail();
        }}
      >
        Your browser can't play this video.
      </video>
    </>
  );
}
