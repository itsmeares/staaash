import {
  generateMediaPreview,
  type MediaPreviewStatus,
} from "@/lib/media-preview-status";
import {
  type ComponentProps,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";

import { VideoPlayer } from "./video-player";
import {
  isPreviewComing,
  usePreviewStatus,
  ViewerChip,
  ViewerNotice,
} from "./viewer-status";

type Attempt = "original" | "copy";
/** The attempt that went wrong: it would not load, or it is `dark`, sound with no picture. */
type Trouble = { attempt: Attempt; dark: boolean };

const isTimeout = (error: unknown) =>
  error instanceof DOMException && error.name === "TimeoutError";

/** The copy's status, and `ask` to request one. `askNow` asks on mount. */
function usePlayableCopy(url: string, askNow: boolean) {
  const [asking, setAsking] = useState(askNow);
  const [refused, setRefused] = useState(false);
  const request = useRef<AbortController | null>(null);

  const send = useCallback(() => {
    const controller = new AbortController();
    request.current = controller;
    // Status checks pause while asking, so a hung request must not hold them.
    const signal = AbortSignal.any([
      controller.signal,
      AbortSignal.timeout(15_000),
    ]);
    generateMediaPreview(url, signal)
      .catch((error: unknown) => {
        if (!controller.signal.aborted && !isTimeout(error)) setRefused(true);
      })
      .finally(() => {
        if (!controller.signal.aborted) setAsking(false);
      });
  }, [url]);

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
  return { status: usePreviewStatus(url, !asking), refused, ask };
}

type Place = Pick<HTMLVideoElement, "currentTime" | "paused">;

/** Starts the copy where the original was, playing or not. */
function useCarryOver() {
  const place = useRef<Place | null>(null);
  const remember = ({ currentTime, paused, readyState }: HTMLVideoElement) => {
    // An original that never loaded leaves the copy to its own autoplay.
    if (readyState) place.current = { currentTime, paused };
  };
  const resume = (video: HTMLVideoElement) => {
    if (!place.current) return;
    video.currentTime = place.current.currentTime;
    if (place.current.paused) video.pause();
    else video.play().catch(() => {});
  };
  return { remember, resume };
}

/** What shows instead of a video that will not load. */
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

/** The line over a playing video. */
function VideoChip({
  coming,
  dark,
  status,
}: {
  coming: boolean;
  dark: boolean;
  status: MediaPreviewStatus | null;
}) {
  // The copy only plays once ready, so a copy still being made is of a video
  // that plays already.
  const shrinking = status === "queued" || status === "processing";
  const chip = dark ? (
    coming ? (
      <ViewerChip>Making a playable copy</ViewerChip>
    ) : (
      <ViewerChip busy={false}>
        This browser can't show a picture for this file
      </ViewerChip>
    )
  ) : shrinking ? (
    <ViewerChip>Making a smaller copy</ViewerChip>
  ) : null;
  return chip ? (
    <span
      aria-live="polite"
      className="absolute inset-x-0 top-2 z-10 flex justify-center"
    >
      {chip}
    </span>
  ) : null;
}

/**
 * The copy's own address, which keeps the browser from mixing cached parts of
 * the original into it. A start time (#t=) stays at the end.
 */
const copyAddress = (src: string) =>
  src.replace(/(?=#|$)/, `${src.includes("?") ? "&" : "?"}copy`);

/**
 * A video that asks the server for a playable copy when the browser cannot
 * show it. Only the browser knows: an HEVC phone video loads in Chromium on
 * Linux with sound and no picture. The sound keeps playing until the copy
 * takes over. Give it a `key` per file.
 */
export function PlayableVideo({
  autoPlay = false,
  downloadHref,
  fill,
  gestures,
  originalAllowed = true,
  src,
  statusUrl,
}: Pick<ComponentProps<typeof VideoPlayer>, "fill" | "gestures"> & {
  autoPlay?: boolean;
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
  const [trouble, setTrouble] = useState<Trouble | null>(
    originalAllowed ? null : { attempt: "original", dark: false },
  );
  const { status, refused, ask } = usePlayableCopy(statusUrl, !originalAllowed);
  const { remember, resume } = useCarryOver();
  // The server answers with the copy once it is ready, at the same address.
  const attempt: Attempt = trouble && status === "ready" ? "copy" : "original";
  const current = trouble?.attempt === attempt ? trouble : null;
  const coming = attempt === "original" && !refused && isPreviewComing(status);
  const fail = (dark: boolean) => {
    setTrouble({ attempt, dark });
    if (attempt === "original") ask();
  };

  if (current && !current.dark) {
    return <NoPicture coming={coming} downloadHref={downloadHref} />;
  }

  return (
    <VideoPlayer
      autoPlay={autoPlay}
      chip={
        <VideoChip coming={coming} dark={current !== null} status={status} />
      }
      fill={fill}
      gestures={gestures}
      src={attempt === "copy" ? copyAddress(src) : src}
      onError={() => fail(false)}
      onLoadedMetadata={(video) => {
        if (attempt === "copy") resume(video);
        // A picture the browser cannot decode loads with no error and a
        // width of 0. Its sound may still play, so the player stays.
        if (video.videoWidth === 0) fail(true);
      }}
      onProgressed={(video) => attempt === "original" && remember(video)}
    />
  );
}
