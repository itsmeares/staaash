import { Maximize, Minimize, PictureInPicture2 } from "lucide-react";
import {
  type ComponentProps,
  type PointerEvent,
  type ReactNode,
  type RefObject,
  useEffect,
  useRef,
  useState,
} from "react";

import { Button } from "@staaash/ui/components/button";
import { cn } from "@staaash/ui/utils";

import {
  PlayerBar,
  skip,
  togglePlay,
  useMedia,
  useMediaKeys,
} from "./media-controls";
import type { useViewerGestures } from "./use-viewer-gestures";
import {
  type Did,
  didByKey,
  DidMark,
  didSkip,
  didToggle,
  PictureMark,
} from "./video-marks";

const HIDE_AFTER = 2500;
const DOUBLE_TAP = 300;

/** iPhones only put the video itself in full screen, with their own controls. */
type PhoneVideo = HTMLVideoElement & { webkitEnterFullscreen?: () => void };

function useFullscreen(box: RefObject<HTMLElement | null>) {
  const [full, setFull] = useState(false);
  useEffect(() => {
    const onChange = () =>
      setFull(
        box.current !== null && document.fullscreenElement === box.current,
      );
    document.addEventListener("fullscreenchange", onChange);
    return () => document.removeEventListener("fullscreenchange", onChange);
  }, [box]);
  const toggle = (video: PhoneVideo | null) => {
    if (document.fullscreenElement) void document.exitFullscreen();
    else if (box.current?.requestFullscreen) {
      box.current.requestFullscreen().catch(() => {});
    } else video?.webkitEnterFullscreen?.();
  };
  return { full, toggle };
}

/** Controls stay while the pointer moves, then go. */
function useAwake() {
  const [awake, setAwake] = useState(true);
  const timer = useRef(0);
  const sleep = () => {
    window.clearTimeout(timer.current);
    setAwake(false);
  };
  const wake = () => {
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setAwake(false), HIDE_AFTER);
    setAwake(true);
  };
  useEffect(() => () => window.clearTimeout(timer.current), []);
  return { awake, wake, sleep };
}

const canPip = () =>
  typeof document !== "undefined" && document.pictureInPictureEnabled;

const togglePip = (video: HTMLVideoElement) =>
  (document.pictureInPictureElement === video
    ? document.exitPictureInPicture()
    : video.requestPictureInPicture()
  ).catch(() => {});

const ownShape = ({ width, height }: { width: number; height: number }) => ({
  aspectRatio: width / height,
  // Small clips still get room for the controls.
  width: `min(100cqw, 100cqh * ${width / height}, ${Math.max(width, 320)}px)`,
});

/** A click plays or pauses. A tap shows the controls, two on a side skip. */
function usePictureTaps(
  shown: boolean,
  { sleep, wake }: Omit<ReturnType<typeof useAwake>, "awake">,
  tell: (did: Did) => void,
) {
  const touched = useRef(false);
  const lastTap = useRef(0);
  const onClick: ComponentProps<"video">["onClick"] = (event) => {
    const video = event.currentTarget;
    if (!touched.current) {
      togglePlay(video);
      return tell(didToggle(video));
    }
    const second = event.timeStamp - lastTap.current < DOUBLE_TAP;
    lastTap.current = event.timeStamp;
    const { left, width } = video.getBoundingClientRect();
    const at = (event.clientX - left) / width;
    if (second && (at < 1 / 3 || at > 2 / 3)) {
      const by = at < 0.5 ? -10 : 10;
      skip(video, by);
      tell(didSkip(by));
      wake();
    } else if (shown) sleep();
    else wake();
  };
  const onPointerDown = (event: PointerEvent) => {
    touched.current = event.pointerType !== "mouse";
  };
  return { byMouse: () => !touched.current, onClick, onPointerDown };
}

function ScreenButtons({
  full,
  onFull,
  video,
}: {
  full: boolean;
  onFull: (video: HTMLVideoElement | null) => void;
  video: RefObject<HTMLVideoElement | null>;
}) {
  return (
    <>
      {canPip() ? (
        <Button
          aria-label="Picture in picture"
          title="Picture in picture"
          className="@max-md:hidden"
          size="icon"
          variant="media"
          onClick={() => video.current && void togglePip(video.current)}
        >
          <PictureInPicture2 aria-hidden />
        </Button>
      ) : null}
      <Button
        aria-label={full ? "Exit full screen" : "Full screen"}
        size="icon"
        title={full ? "Exit full screen (F)" : "Full screen (F)"}
        variant="media"
        onClick={() => onFull(video.current)}
      >
        {full ? <Minimize aria-hidden /> : <Maximize aria-hidden />}
      </Button>
    </>
  );
}

/**
 * A video with the same controls in every browser. It takes the video's own
 * shape inside the room it gets, or all of the room with `fill`.
 */
// Mostly markup, with one short condition per part.
// fallow-ignore-next-line complexity
export function VideoPlayer({
  autoPlay,
  chip,
  fill = false,
  gestures,
  onError,
  onLoadedMetadata,
  onProgressed,
  src,
}: {
  autoPlay: boolean;
  /** A short line over the picture. */
  chip?: ReactNode;
  fill?: boolean;
  /** Swipes to the next file, on phones. */
  gestures?: Pick<ReturnType<typeof useViewerGestures>, "handlers" | "style">;
  onError: () => void;
  onLoadedMetadata: (video: HTMLVideoElement) => void;
  /** Any change of place, sound, speed or playing. */
  onProgressed: (video: HTMLVideoElement) => void;
  src: string;
}) {
  const box = useRef<HTMLDivElement>(null);
  const ref = useRef<HTMLVideoElement>(null);
  const state = useMedia(ref, src, () => {
    if (ref.current) onProgressed(ref.current);
  });
  const { full, toggle: toggleFull } = useFullscreen(box);
  const { awake, wake, sleep } = useAwake();
  const [did, setDid] = useState<(Did & { id: number }) | null>(null);
  const tell = (next: Did) =>
    setDid((last) => ({ ...next, id: (last?.id ?? 0) + 1 }));
  const [menuOpen, setMenuOpen] = useState(false);
  const [size, setSize] = useState<{ width: number; height: number }>();
  const shown = awake || !state.playing || menuOpen;

  useMediaKeys(box, ref, (key) => {
    wake();
    const next = ref.current && didByKey(key, ref.current);
    if (next) tell(next);
    if (key !== "f") return false;
    toggleFull(ref.current);
    return true;
  });
  // The viewer opens on the player, so Space plays instead of closing it.
  useEffect(() => {
    if (autoPlay) box.current?.focus({ preventScroll: true });
  }, [autoPlay]);

  const taps = usePictureTaps(shown, { sleep, wake }, tell);

  const swipes = full ? undefined : gestures;
  return (
    <div className="[container-type:size] pointer-events-none flex size-full items-center justify-center">
      <div
        aria-label="Video player"
        className={cn(
          // Menus and buttons sit on the picture in both themes.
          "dark @container pointer-events-auto relative overflow-hidden bg-black text-white outline-none",
          fill ? "size-full" : "rounded-lg",
          !shown && "cursor-none",
          // Until the video tells its shape, the box would be a wrong one that
          // jumps. It shows only when that takes long.
          !size && !fill && "animate-in delay-600 fill-mode-backwards fade-in",
        )}
        ref={box}
        role="group"
        style={
          fill ? undefined : ownShape(size ?? { width: 1280, height: 720 })
        }
        tabIndex={-1}
        onPointerLeave={sleep}
        onPointerMove={(event) => event.pointerType === "mouse" && wake()}
      >
        <video
          {...swipes?.handlers}
          autoPlay={autoPlay}
          className="block size-full touch-none object-contain"
          key={src}
          playsInline
          preload="metadata"
          ref={ref}
          src={src}
          style={swipes?.style}
          onClick={taps.onClick}
          onDoubleClick={() => taps.byMouse() && toggleFull(ref.current)}
          onError={onError}
          onLoadedMetadata={(event) => {
            const { videoWidth: width, videoHeight: height } =
              event.currentTarget;
            if (width) setSize({ width, height });
            onLoadedMetadata(event.currentTarget);
          }}
          onPointerDown={(event) => {
            taps.onPointerDown(event);
            swipes?.handlers.onPointerDown(event);
          }}
        >
          Your browser can't play this video.
        </video>
        {chip}
        <PictureMark {...state} />
        <div
          className={cn(
            // The shade over the picture lets clicks and taps through.
            "pointer-events-none absolute inset-x-0 bottom-0 grid bg-linear-to-t from-black/80 to-transparent px-3 pt-10 pb-2 transition-opacity duration-150 has-focus-visible:opacity-100 motion-reduce:transition-none",
            shown ? "*:pointer-events-auto" : "opacity-0",
          )}
        >
          <PlayerBar
            container={box}
            media={ref}
            state={state}
            onMenuOpenChange={setMenuOpen}
          >
            <ScreenButtons full={full} video={ref} onFull={toggleFull} />
          </PlayerBar>
        </div>
        {did ? <DidMark {...did} key={did.id} /> : null}
      </div>
    </div>
  );
}
