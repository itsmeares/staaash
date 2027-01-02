import { PictureInPicture } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";

import { Button } from "@staaash/ui/components/button";
import { cn } from "@staaash/ui/utils";

import { prefersReducedMotion } from "@/lib/theme";

import {
  clock,
  focusPlayer,
  LoadingRing,
  PlayButton,
  Scrubber,
  SkipButton,
  SpeedMenu,
  useMedia,
  useMediaKeys,
  VolumeControl,
} from "./media-controls";
import cdSmall from "./cd-small.webp";
import cd from "./cd.webp";
import { flyFromMini } from "./leaving";
import { MiddleName } from "@staaash/ui/components/middle-name";
import { openSong, type Song, songAudio, songTitle } from "./now-playing";
import { ViewerNotice } from "./viewer-status";

/** White on the files behind, which can be a bright photo. */
const readable = "drop-shadow-[0_0_6px_rgb(0_0_0/0.7)]";

/** Turns while the song plays. Like a real one it needs a moment to start and stop. */
function Cd({ small }: { small: boolean }) {
  const image = useRef<HTMLImageElement>(null);
  useEffect(() => {
    const audio = songAudio.current;
    if (!audio || !image.current || prefersReducedMotion()) return;
    const spin = image.current.animate(
      { transform: ["rotate(0deg)", "rotate(360deg)"] },
      { duration: 6000, iterations: Infinity },
    );
    // Faster with the song's own speed.
    const speed = () => (audio.paused ? 0 : audio.playbackRate);
    spin.playbackRate = speed();
    // The mini and the full player show the same turn at the same time.
    spin.currentTime = audio.currentTime * 1000;
    let frame = 0;
    const change = () => {
      cancelAnimationFrame(frame);
      const from = spin.playbackRate;
      const to = speed();
      const began = performance.now();
      const step = (now: number) => {
        const at = Math.min(Math.max((now - began) / 1400, 0), 1);
        spin.playbackRate = from + (to - from) * at * at * (3 - 2 * at);
        if (at < 1) frame = requestAnimationFrame(step);
      };
      frame = requestAnimationFrame(step);
    };
    const events = ["play", "pause", "ratechange"];
    for (const name of events) audio.addEventListener(name, change);
    return () => {
      cancelAnimationFrame(frame);
      for (const name of events) audio.removeEventListener(name, change);
      // Not cancelled, which would turn it back while the viewer fades out.
      spin.pause();
    };
  }, []);
  return (
    <img
      alt=""
      className="size-full rounded-full"
      ref={image}
      // The big one gets rough edges when a browser shrinks it this much.
      src={small ? cdSmall : cd}
    />
  );
}

/** The cover saved in the song, or a CD. */
export function SongCover({
  coverUrl,
  small = false,
}: Pick<Song, "coverUrl"> & { small?: boolean }) {
  const [failed, setFailed] = useState<string | null>(null);
  return coverUrl && coverUrl !== failed ? (
    <img
      alt=""
      className={cn(
        "size-full object-cover",
        small ? "rounded-lg" : "rounded-2xl",
      )}
      src={coverUrl}
      onError={() => setFailed(coverUrl)}
    />
  ) : (
    <Cd small={small} />
  );
}

export function AudioPlayer({
  coverUrl,
  downloadHref,
  id = null,
  name,
  onMinimize,
  src,
}: Pick<Song, "coverUrl" | "name" | "src"> & {
  /** For a song the browser can't play. */
  downloadHref?: string | null;
  id?: string | null;
  /** Closes the viewer and leaves the song in the mini player. */
  onMinimize?: () => void;
}) {
  const box = useRef<HTMLDivElement>(null);
  const cover = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => flyFromMini(cover.current), []);
  // Before the state is read, which would still be the last song's.
  useEffect(
    () => openSong({ coverUrl, id, name, src }),
    [coverUrl, id, name, src],
  );
  const state = useMedia(songAudio);
  useMediaKeys(box, songAudio, (key) => {
    if (key !== "i" || !onMinimize) return false;
    onMinimize();
    return true;
  });
  useEffect(() => box.current?.focus({ preventScroll: true }), [src]);

  if (state.failed) {
    return (
      <ViewerNotice
        downloadHref={downloadHref}
        title="Your browser can't play this song"
      />
    );
  }

  return (
    // The room around the player is not its own, so a click there closes it.
    <div className="dark [container-type:size] pointer-events-none grid size-full grid-cols-[minmax(0,1fr)] place-items-center text-white">
      <div
        aria-label="Audio player"
        className="pointer-events-auto w-104 max-w-full outline-none select-none"
        ref={box}
        role="group"
        tabIndex={-1}
      >
        <div className="flex flex-col items-center gap-5">
          <div
            className="size-[min(16rem,100cqw-6rem,100cqh-13rem)] [@container(max-height:19rem)]:hidden"
            data-cover
            ref={cover}
          >
            <SongCover coverUrl={coverUrl} />
          </div>
          <MiddleName
            className={cn("max-w-full font-heading text-xl", readable)}
            name={songTitle(name)}
          />
          <div className={cn("w-full", readable)}>
            <Scrubber
              duration={state.duration}
              loaded={state.loaded}
              media={songAudio}
              playing={state.playing}
              time={state.time}
            />
            <div className="flex justify-between px-2 text-label text-white/80 tabular-nums">
              <span>{clock(state.time)}</span>
              <span>{clock(state.duration)}</span>
            </div>
          </div>
          <div
            className={cn(
              "grid w-full grid-cols-[1fr_auto_1fr] items-center",
              readable,
            )}
            onMouseDown={(event) => focusPlayer(event, box)}
          >
            <VolumeControl
              className="w-24 min-w-0"
              media={songAudio}
              muted={state.muted}
              volume={state.volume}
            />
            <div className="flex items-center gap-2">
              <SkipButton by={-10} media={songAudio} />
              <span className="relative">
                <PlayButton
                  className="rounded-full before:rounded-full"
                  media={songAudio}
                  playing={state.playing}
                  size="icon-xl"
                  variant="inverse"
                />
                {state.waiting ? <LoadingRing className="-inset-3" /> : null}
              </span>
              <SkipButton by={10} media={songAudio} />
            </div>
            <div className="flex items-center justify-self-end">
              <SpeedMenu container={box} media={songAudio} rate={state.rate} />
              {onMinimize ? (
                <Button
                  aria-label="Mini player"
                  size="icon"
                  title="Mini player (I)"
                  variant="media"
                  onClick={onMinimize}
                >
                  <PictureInPicture aria-hidden />
                </Button>
              ) : null}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
