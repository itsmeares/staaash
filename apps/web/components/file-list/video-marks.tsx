import {
  FastForward,
  type LucideIcon,
  Pause,
  Play,
  Rewind,
} from "lucide-react";

import { cn } from "@staaash/ui/utils";

import { LoadingRing, type MediaState } from "./media-controls";

/** What a click, tap or key just did. */
export type Did = { Icon?: LucideIcon; side?: "start" | "end"; text?: string };

export const didToggle = (video: HTMLVideoElement): Did => ({
  Icon: video.paused ? Pause : Play,
});
export const didSkip = (by: number): Did => ({
  Icon: by < 0 ? Rewind : FastForward,
  side: by < 0 ? "start" : "end",
  text: `${Math.abs(by)} seconds`,
});

const SKIPS: Partial<Record<string, number>> = {
  ArrowLeft: -5,
  ArrowRight: 5,
  j: -10,
  l: 10,
};

export function didByKey(key: string, video: HTMLVideoElement): Did | null {
  const skipped = SKIPS[key];
  if (skipped) return didSkip(skipped);
  if (key === " " || key === "k") return didToggle(video);
  if (key === "<" || key === ">") return { text: `${video.playbackRate}×` };
  if (key === "ArrowUp" || key === "ArrowDown" || key === "m") {
    const silent = video.muted || video.volume === 0;
    return {
      text: silent ? "Muted" : `Volume ${Math.round(video.volume * 100)}%`,
    };
  }
  return null;
}

function Disc({ Icon }: { Icon: LucideIcon }) {
  return (
    <span className="grid size-16 place-items-center rounded-full bg-black/65 ring-1 ring-white/20">
      <Icon
        className={cn(
          "size-7 fill-current",
          Icon === Play && "translate-x-0.5",
        )}
      />
    </span>
  );
}

/** Shows for a moment what just happened. Give it a new `key` each time. */
export function DidMark({ Icon, side, text }: Did) {
  return (
    <span
      aria-hidden
      className={cn(
        // On a small picture the controls take the lower part.
        "pointer-events-none absolute inset-0 flex animate-out items-center justify-center delay-300 duration-300 fill-mode-forwards fade-out @max-md:bottom-14",
        side === "start" && "justify-start",
        side === "end" && "justify-end",
      )}
    >
      {Icon && !text ? <Disc Icon={Icon} /> : null}
      {Icon && text ? (
        <span className="grid w-1/3 justify-items-center gap-1 text-body font-medium drop-shadow-[0_0_6px_rgb(0_0_0/0.7)]">
          <Icon className="size-8 fill-current" />
          {text}
        </span>
      ) : null}
      {text && !Icon ? (
        <span className="rounded-full bg-black/65 px-4 py-2 text-body font-medium tabular-nums">
          {text}
        </span>
      ) : null}
    </span>
  );
}

/** Loading, or a play button on a video that has not started. */
export function PictureMark({ playing, time, waiting }: MediaState) {
  if (waiting) {
    return (
      <span className="pointer-events-none absolute inset-0 grid place-items-center">
        <LoadingRing className="relative size-12" />
      </span>
    );
  }
  return playing || time > 0 ? null : (
    <span
      aria-hidden
      className="pointer-events-none absolute inset-0 grid place-items-center"
    >
      <Disc Icon={Play} />
    </span>
  );
}
