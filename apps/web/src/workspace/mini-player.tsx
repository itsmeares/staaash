import { Link } from "@tanstack/react-router";
import { Maximize2, X } from "lucide-react";
import { useEffect, useLayoutEffect, useRef } from "react";

import { SongCover } from "@/components/file-list/audio-player";
import { fadeOutOnceGone } from "@/components/file-list/leaving";
import {
  cannotPlay,
  clock,
  PlayButton,
  Scrubber,
  useMedia,
  useMediaKeys,
} from "@/components/file-list/media-controls";
import { MiddleName } from "@/components/file-list/middle-name";
import {
  type Song,
  songAudio,
  songTitle,
  stopSong,
  useMiniSong,
} from "@/components/file-list/now-playing";
import { Button } from "@staaash/ui/components/button";
import { toast } from "@staaash/ui/components/toast";

/** The song that goes on after its viewer closed, over every workspace page. */
export function MiniPlayer() {
  const song = useMiniSong();
  // Signing out ends the song too.
  useEffect(() => stopSong, []);
  return song ? <MiniSong key={song.src} song={song} /> : null;
}

function MiniSong({ song }: { song: Song }) {
  const box = useRef<HTMLDivElement>(null);
  const state = useMedia(songAudio);
  useMediaKeys(box, songAudio);
  useLayoutEffect(
    () => (box.current ? fadeOutOnceGone(box.current) : undefined),
    [],
  );
  useEffect(() => {
    const audio = songAudio.current;
    const onError = () => {
      if (!audio || !cannotPlay(audio)) return;
      stopSong();
      toast.error("The song stopped. Its file could not load.");
    };
    // A video that starts takes over.
    const onPlay = (event: Event) => event.target !== audio && audio?.pause();
    audio?.addEventListener("error", onError);
    document.addEventListener("play", onPlay, true);
    return () => {
      audio?.removeEventListener("error", onError);
      document.removeEventListener("play", onPlay, true);
    };
  }, []);
  const open = {
    to: "/files/view/$fileId",
    params: { fileId: song.id ?? "" },
  } as const;
  return (
    <div
      aria-label="Mini player"
      className="fixed inset-x-3 bottom-[calc(5.25rem+env(safe-area-inset-bottom))] z-37 animate-in rounded-xl border border-border bg-popover text-popover-foreground shadow-floating duration-260 ease-out select-none fade-in slide-in-from-bottom-2 motion-reduce:animate-none sm:inset-x-auto sm:end-6 sm:bottom-6 sm:w-88"
      data-slot="mini-player"
      ref={box}
      role="group"
    >
      <div className="flex items-center gap-1 p-2 pb-0">
        <Link
          {...open}
          className="flex min-w-0 flex-1 items-center gap-3 rounded-lg outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <span className="size-11 shrink-0" data-cover>
            <SongCover coverUrl={song.coverUrl} small />
          </span>
          <span className="grid min-w-0">
            <MiddleName
              className="text-body font-medium"
              name={songTitle(song.name)}
            />
            <span className="text-label text-muted-foreground tabular-nums">
              {clock(state.time)} / {clock(state.duration)}
            </span>
          </span>
        </Link>
        <PlayButton media={songAudio} playing={state.playing} variant="ghost" />
        <Button
          aria-label="Open the player"
          render={<Link {...open} />}
          size="icon"
          title="Open the player"
          variant="ghost-muted"
        >
          <Maximize2 aria-hidden />
        </Button>
        <Button
          aria-label="Stop and close"
          size="icon"
          title="Stop and close"
          variant="ghost-muted"
          onClick={stopSong}
        >
          <X aria-hidden />
        </Button>
      </div>
      <Scrubber
        duration={state.duration}
        loaded={state.loaded}
        media={songAudio}
        playing={state.playing}
        time={state.time}
      />
    </div>
  );
}
