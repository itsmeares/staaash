import {
  Gauge,
  Pause,
  Play,
  RotateCcw,
  RotateCw,
  Volume1,
  Volume2,
  VolumeX,
} from "lucide-react";
import {
  type MouseEvent,
  type ReactNode,
  type RefObject,
  useEffect,
  useEffectEvent,
  useState,
} from "react";

import { Button, type ButtonProps } from "@staaash/ui/components/button";
import {
  Menu,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuTrigger,
} from "@staaash/ui/components/menu";
import { Spinner } from "@staaash/ui/components/spinner";
import { cn } from "@staaash/ui/utils";

const VOLUME_KEY = "staaash:volume";
const MUTED_KEY = "staaash:muted";
const RATES = [0.5, 0.75, 1, 1.25, 1.5, 2];

/** For a browser that blocks storage, which must not stop the player. */
let lastSound = { volume: 1, muted: false };
const savedSound = () => {
  try {
    const volume = Number(localStorage.getItem(VOLUME_KEY) ?? 1);
    return {
      volume: Number.isFinite(volume) ? Math.min(1, Math.max(0, volume)) : 1,
      muted: localStorage.getItem(MUTED_KEY) === "1",
    };
  } catch {
    return lastSound;
  }
};
const saveSound = ({ volume, muted }: HTMLMediaElement) => {
  lastSound = { volume, muted };
  try {
    localStorage.setItem(VOLUME_KEY, String(volume));
    localStorage.setItem(MUTED_KEY, muted ? "1" : "0");
  } catch {}
};

/** The speed for the next song or video, until the page loads again. */
const nextRate: Record<string, number> = {};
const setRate = (media: HTMLMediaElement, rate: number) => {
  nextRate[media.tagName] = rate;
  // A new file starts at the default speed.
  media.defaultPlaybackRate = rate;
  media.playbackRate = rate;
};

export const clock = (seconds: number) => {
  if (!Number.isFinite(seconds)) return "0:00";
  const whole = Math.floor(seconds);
  const hours = Math.floor(whole / 3600);
  const minutes = Math.floor((whole % 3600) / 60);
  const rest = String(whole % 60).padStart(2, "0");
  return hours
    ? `${hours}:${String(minutes).padStart(2, "0")}:${rest}`
    : `${minutes}:${rest}`;
};

/** How far the part being played has loaded. */
const loadedUntil = ({ buffered, currentTime }: HTMLMediaElement) => {
  for (let i = 0; i < buffered.length; i++) {
    if (buffered.start(i) <= currentTime && currentTime <= buffered.end(i)) {
      return buffered.end(i);
    }
  }
  return currentTime;
};

type MediaRef = RefObject<HTMLMediaElement | null>;
export type MediaState = ReturnType<typeof read>;

/**
 * The file never loaded. A song that did goes on after an error in Firefox,
 * like on a computer with no sound output.
 */
export const cannotPlay = (media: HTMLMediaElement) =>
  media.error !== null && Number.isNaN(media.duration);

const read = (media: HTMLMediaElement) => ({
  playing: !media.paused && !media.ended,
  waiting: !media.paused && media.readyState < media.HAVE_FUTURE_DATA,
  time: media.currentTime,
  duration: Number.isFinite(media.duration) ? media.duration : 0,
  loaded: loadedUntil(media),
  volume: media.volume,
  muted: media.muted,
  rate: media.playbackRate,
  failed: cannotPlay(media),
});

export const togglePlay = (media: HTMLMediaElement) => {
  if (media.paused) media.play().catch(() => {});
  else media.pause();
};

export const skip = (media: HTMLMediaElement, by: number) => {
  if (!Number.isFinite(media.duration)) return;
  media.currentTime = Math.max(
    0,
    Math.min(media.duration, media.currentTime + by),
  );
};

const seekTo = (media: HTMLMediaElement, part: number) => {
  if (Number.isFinite(media.duration))
    media.currentTime = media.duration * part;
};

const setVolume = (media: HTMLMediaElement, volume: number) => {
  media.volume = Math.max(0, Math.min(1, volume));
  media.muted = false;
};

const toggleMute = (media: HTMLMediaElement) => {
  const silent = media.muted || media.volume === 0;
  if (silent && media.volume === 0) media.volume = 0.5;
  media.muted = !silent;
};

const stepRate = (media: HTMLMediaElement, by: 1 | -1) => {
  const next = RATES[RATES.indexOf(media.playbackRate) + by];
  if (next) setRate(media, next);
};

const EVENTS = [
  "durationchange",
  "emptied",
  "ended",
  "error",
  "pause",
  "play",
  "playing",
  "progress",
  "ratechange",
  "seeking",
  "timeupdate",
  "volumechange",
  "waiting",
];

/**
 * What an audio or video element is doing. The volume is shared by both and
 * kept for next time.
 */
export function useMedia(
  ref: MediaRef,
  /** The element is a new one for each address. */
  src?: string,
  onChange?: (media: HTMLMediaElement) => void,
) {
  const [state, setState] = useState<MediaState>({
    playing: false,
    waiting: false,
    time: 0,
    duration: 0,
    loaded: 0,
    volume: 1,
    muted: false,
    rate: 1,
    failed: false,
  });
  const changed = useEffectEvent((event: Event) => {
    const media = event.currentTarget as HTMLMediaElement;
    if (event.type === "volumechange") saveSound(media);
    setState(read(media));
    onChange?.(media);
  });

  useEffect(() => {
    const media = ref.current;
    if (!media) return;
    Object.assign(media, savedSound());
    setRate(media, nextRate[media.tagName] ?? 1);
    setState(read(media));
    for (const name of EVENTS) media.addEventListener(name, changed);
    return () => {
      for (const name of EVENTS) media.removeEventListener(name, changed);
    };
  }, [ref, src]);

  return state;
}

const KEYS: Partial<Record<string, (media: HTMLMediaElement) => void>> = {
  " ": togglePlay,
  k: togglePlay,
  ArrowLeft: (media) => skip(media, -5),
  ArrowRight: (media) => skip(media, 5),
  j: (media) => skip(media, -10),
  l: (media) => skip(media, 10),
  ArrowUp: (media) => setVolume(media, media.volume + 0.1),
  ArrowDown: (media) => setVolume(media, media.volume - 0.1),
  m: toggleMute,
  Home: (media) => seekTo(media, 0),
  End: (media) => seekTo(media, 1),
  "<": (media) => stepRate(media, -1),
  ">": (media) => stepRate(media, 1),
};

/** The focus is where the player listens, and nothing there needs the key. */
const isForPlayer = (event: KeyboardEvent, box: HTMLElement) => {
  const { key, target } = event;
  if (!(target instanceof Element)) return false;
  if (event.ctrlKey || event.metaKey || event.altKey) return false;
  if (event.shiftKey && key.startsWith("Arrow")) return false;
  if (target.closest("[role=menu], input:not([data-scrubber])")) return false;
  if (key === " " && target.closest("button, a")) return false;
  // They open the menu.
  if (/^Arrow(Up|Down)$/.test(key) && target.closest("[aria-haspopup=menu]"))
    return false;
  const viewer = box.closest("[data-slot=media-viewer]");
  if (viewer && target === document.body) return true;
  return (viewer ?? box).contains(target);
};

/**
 * Player keys. In the viewer they work wherever the focus is, on a page only
 * inside the player. Shift with an arrow is left for the viewer, which goes to
 * the next file.
 */
export function useMediaKeys(
  box: RefObject<HTMLElement | null>,
  media: MediaRef,
  onKeyUsed?: (key: string) => boolean,
) {
  const onKey = useEffectEvent((event: KeyboardEvent) => {
    if (!box.current || !media.current || !isForPlayer(event, box.current)) {
      return;
    }
    const key = event.key.length === 1 ? event.key.toLowerCase() : event.key;
    const act = /^[0-9]$/.test(key)
      ? (element: HTMLMediaElement) => seekTo(element, Number(key) / 10)
      : KEYS[key];
    act?.(media.current);
    if (onKeyUsed?.(key) || act) event.preventDefault();
  });
  useEffect(() => {
    // Before the viewer's own keys, which skip what is already handled.
    document.addEventListener("keydown", onKey, true);
    return () => document.removeEventListener("keydown", onKey, true);
  }, []);
}

// The track is 4 px, the area to press is 20, or 36 for a finger. The corners
// are the padding plus 2 px, which makes the ends of the track round.
const slider =
  "h-5 w-full cursor-pointer appearance-none rounded-full bg-clip-content bg-origin-content p-2 outline-none pointer-coarse:h-9 pointer-coarse:rounded-[10px/18px] pointer-coarse:py-4 focus-visible:ring-2 focus-visible:ring-current [&::-moz-range-thumb]:size-3.5 [&::-moz-range-thumb]:rounded-full [&::-moz-range-thumb]:border-0 [&::-moz-range-thumb]:bg-current [&::-webkit-slider-thumb]:size-3.5 [&::-webkit-slider-thumb]:appearance-none [&::-webkit-slider-thumb]:rounded-full [&::-webkit-slider-thumb]:bg-current";
const filled = (percent: number, loaded = percent) => {
  // The thumb's middle, which stays half a thumb inside both ends.
  const at = (value: number) => `calc(7px + (100% - 14px) * ${value / 100})`;
  return {
    backgroundImage: `linear-gradient(90deg, var(--primary) ${at(percent)}, color-mix(in srgb, currentColor 45%, transparent) ${at(percent)} ${at(loaded)}, color-mix(in srgb, currentColor 20%, transparent) ${at(loaded)})`,
  };
};

/** The time as it runs. The browser only tells it a few times a second. */
function useRunningTime(
  media: MediaRef,
  {
    duration,
    playing,
    time,
  }: { duration: number; playing: boolean; time: number },
) {
  const [now, setNow] = useState(time);
  useEffect(() => {
    if (!playing || !duration) return;
    // Steps too small to see, so a long song draws less often than a clip.
    const step = duration / 2000;
    let frame = 0;
    const tick = () => {
      const at = media.current?.currentTime ?? 0;
      setNow(Math.round(at / step) * step);
      frame = requestAnimationFrame(tick);
    };
    tick();
    return () => cancelAnimationFrame(frame);
  }, [duration, media, playing]);
  return playing ? now : time;
}

/** The bar to move through the sound or video, with the time under the pointer. */
export function Scrubber({
  duration,
  loaded,
  media,
  playing,
  time: toldTime,
}: {
  duration: number;
  loaded: number;
  media: MediaRef;
  playing: boolean;
  time: number;
}) {
  const time = useRunningTime(media, { duration, playing, time: toldTime });
  const [hint, setHint] = useState<{ x: number; time: number } | null>(null);
  const percent = (seconds: number) =>
    duration ? (seconds / duration) * 100 : 0;
  return (
    <div
      className="relative w-full"
      onPointerLeave={() => setHint(null)}
      onPointerMove={(event) => {
        if (!duration) return;
        const { left, width } = event.currentTarget.getBoundingClientRect();
        // The bar starts and ends half a thumb and its padding inside.
        const edge = 15;
        const x = event.clientX - left;
        const at = Math.max(0, Math.min(1, (x - edge) / (width - 2 * edge)));
        setHint({
          x: Math.max(24, Math.min(width - 24, x)),
          time: at * duration,
        });
      }}
    >
      {hint ? (
        <span
          aria-hidden
          className="pointer-events-none absolute bottom-full z-10 -translate-x-1/2 rounded-md bg-black/80 px-2 py-0.5 text-label text-white tabular-nums"
          style={{ left: hint.x }}
        >
          {clock(hint.time)}
        </span>
      ) : null}
      <input
        aria-label="Position"
        aria-valuetext={`${clock(time)} of ${clock(duration)}`}
        className={cn("block", slider)}
        data-scrubber
        max={duration}
        min={0}
        step="any"
        style={filled(percent(time), percent(loaded))}
        type="range"
        value={time}
        onChange={(event) => {
          if (media.current) {
            media.current.currentTime = Number(event.target.value);
          }
        }}
      />
    </div>
  );
}

/** Phones ignore page volume and use their own buttons, so they get mute only. */
export function VolumeControl({
  className,
  media,
  muted,
  volume,
}: {
  className?: string;
  media: MediaRef;
  muted: boolean;
  volume: number;
}) {
  const silent = muted || volume === 0;
  const VolumeIcon = silent ? VolumeX : volume < 0.5 ? Volume1 : Volume2;
  return (
    <div className="flex min-w-0 items-center gap-1">
      <Button
        aria-label={silent ? "Unmute" : "Mute"}
        size="icon"
        title={silent ? "Unmute (M)" : "Mute (M)"}
        variant="media"
        onClick={() => media.current && toggleMute(media.current)}
      >
        <VolumeIcon aria-hidden />
      </Button>
      <input
        aria-label="Volume"
        className={cn(slider, "pointer-coarse:hidden", className)}
        max={1}
        min={0}
        step={0.05}
        style={filled(silent ? 0 : volume * 100)}
        type="range"
        value={silent ? 0 : volume}
        onChange={(event) =>
          media.current && setVolume(media.current, Number(event.target.value))
        }
      />
    </div>
  );
}

export function SpeedMenu({
  container,
  media,
  onOpenChange,
  rate,
}: {
  /** Where the menu goes: full screen only shows what is inside the player. */
  container: RefObject<HTMLElement | null>;
  media: MediaRef;
  onOpenChange?: (open: boolean) => void;
  rate: number;
}) {
  return (
    <Menu modal={false} onOpenChange={onOpenChange}>
      <MenuTrigger
        aria-label={`Speed, ${rate}×`}
        title="Speed (< and >)"
        render={<Button size="sm" variant="media" />}
      >
        <Gauge aria-hidden />
        <span className="tabular-nums">{rate}×</span>
      </MenuTrigger>
      <MenuPopup portalProps={{ container }} side="top">
        <MenuRadioGroup
          value={rate}
          onValueChange={(value: number) => {
            if (media.current) setRate(media.current, value);
          }}
        >
          {RATES.map((value) => (
            <MenuRadioItem closeOnClick key={value} value={value}>
              {value === 1 ? "Normal" : `${value}×`}
            </MenuRadioItem>
          ))}
        </MenuRadioGroup>
      </MenuPopup>
    </Menu>
  );
}

/** A click on a button focuses the player, so its keys work from then on. */
export const focusPlayer = (
  event: MouseEvent,
  player: RefObject<HTMLElement | null>,
) => {
  // An opening menu closes again when the focus moves.
  if (!(event.target as Element).closest("button:not([aria-haspopup])")) return;
  event.preventDefault();
  player.current?.focus({ preventScroll: true });
};

/** Only for a real wait. Most jumps are over before it shows. */
export const LoadingRing = ({ className }: { className: string }) => (
  <span
    className={cn(
      "pointer-events-none absolute animate-in delay-300 fill-mode-backwards fade-in",
      className,
    )}
  >
    <Spinner className="size-full" strokeWidth={1.5} />
  </span>
);

export function PlayButton({
  className,
  media,
  playing,
  size = "icon",
  variant = "media",
}: {
  className?: string;
  media: MediaRef;
  playing: boolean;
  size?: ButtonProps["size"];
  variant?: ButtonProps["variant"];
}) {
  return (
    <Button
      aria-label={playing ? "Pause" : "Play"}
      className={className}
      size={size}
      title={playing ? "Pause (Space)" : "Play (Space)"}
      variant={variant}
      onClick={() => media.current && togglePlay(media.current)}
    >
      {playing ? (
        <Pause aria-hidden className="fill-current" />
      ) : (
        <Play aria-hidden className="fill-current" />
      )}
    </Button>
  );
}

export function SkipButton({
  by,
  className,
  media,
}: {
  by: 10 | -10;
  className?: string;
  media: MediaRef;
}) {
  const label = by < 0 ? "Back 10 seconds" : "Forward 10 seconds";
  const Arrow = by < 0 ? RotateCcw : RotateCw;
  return (
    <Button
      aria-label={label}
      className={className}
      size="icon"
      title={`${label} (${by < 0 ? "J" : "L"})`}
      variant="media"
      onClick={() => media.current && skip(media.current, by)}
    >
      <Arrow aria-hidden className="size-5.5" strokeWidth={1.75}>
        <text
          className="fill-current stroke-none font-bold"
          fontSize="8.5"
          textAnchor="middle"
          x="12"
          y="15.2"
        >
          10
        </text>
      </Arrow>
    </Button>
  );
}

/** The bar along the bottom of a player. It needs an `@container` around it. */
export function PlayerBar({
  children,
  container,
  media,
  onMenuOpenChange,
  state,
}: {
  /** Buttons at the end, after the speed. */
  children?: ReactNode;
  container: RefObject<HTMLElement | null>;
  media: MediaRef;
  onMenuOpenChange?: (open: boolean) => void;
  state: MediaState;
}) {
  return (
    <>
      <Scrubber
        duration={state.duration}
        loaded={state.loaded}
        media={media}
        playing={state.playing}
        time={state.time}
      />
      <div
        className="flex items-center gap-1"
        onMouseDown={(event) => focusPlayer(event, container)}
      >
        <PlayButton media={media} playing={state.playing} />
        <SkipButton by={-10} className="@max-xs:hidden" media={media} />
        <SkipButton by={10} className="@max-xs:hidden" media={media} />
        <VolumeControl
          className="w-20 @max-md:hidden"
          media={media}
          muted={state.muted}
          volume={state.volume}
        />
        <span className="ms-1 text-label whitespace-nowrap tabular-nums">
          {clock(state.time)}
          <span className="text-white/80 @max-sm:hidden">
            {" / "}
            {clock(state.duration)}
          </span>
        </span>
        <span className="flex-1" />
        <SpeedMenu
          container={container}
          media={media}
          rate={state.rate}
          onOpenChange={onMenuOpenChange}
        />
        {children}
      </div>
    </>
  );
}
