import { useSyncExternalStore } from "react";

import cd from "./cd.webp";
import { cannotPlay, skip } from "./media-controls";

export type Song = {
  /** The person's own file, which the mini player can open. Null in Locked and on links. */
  id: string | null;
  name: string;
  src: string;
  coverUrl?: string | null;
};
type Playing = { song: Song; mini: boolean };

/**
 * One sound for the whole app. No component owns it, so a song goes on while
 * the viewer closes and the mini player takes over.
 */
export const songAudio = {
  current: typeof Audio === "undefined" ? null : new Audio(),
};

let playing: Playing | null = null;
let players = 0;
const listeners = new Set<() => void>();
const set = (next: Playing | null) => {
  playing = next;
  for (const listener of listeners) listener();
};

/** The song in the mini player, or null while the full player shows it. */
export const useMiniSong = () =>
  useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => (playing?.mini ? playing.song : null),
    () => null,
  );

export const songTitle = (name: string) => name.replace(/\.[^.]+$/, "");

/** The song for the lock screen and the keyboard's media keys. */
function tellSystem(song: Song | null) {
  const session = navigator.mediaSession;
  if (!session) return;
  session.metadata = song?.id
    ? new MediaMetadata({
        title: songTitle(song.name),
        artwork: [{ src: new URL(song.coverUrl ?? cd, location.href).href }],
      })
    : null;
  for (const [action, by] of [
    ["seekbackward", -10],
    ["seekforward", 10],
  ] as const)
    session.setActionHandler(
      action,
      song && (() => songAudio.current && skip(songAudio.current, by)),
    );
}

export function stopSong() {
  const audio = songAudio.current;
  audio?.pause();
  audio?.removeAttribute("src");
  audio?.load();
  tellSystem(null);
  set(null);
}

/** The full player shows this song. Opened from the mini player, it goes on. */
export function openSong(song: Song) {
  const audio = songAudio.current;
  if (!audio) return;
  document.body.append(audio);
  players++;
  if (playing?.song.src !== song.src) {
    audio.src = song.src;
    audio.play().catch(() => {});
  }
  tellSystem(song);
  set({ song, mini: false });
  return () => {
    players--;
    // Later, because the next song in the viewer opens right after this one.
    setTimeout(() => {
      if (!players && !playing?.mini) stopSong();
    });
  };
}

export function minimizeSong() {
  const audio = songAudio.current;
  if (playing && audio && !cannotPlay(audio)) set({ ...playing, mini: true });
}

/** Nothing may name a song that is in Locked now, maybe inside a folder. */
export function stopLockedSong(moved: { id: string; kind: string }[]) {
  const id = playing?.song.id;
  if (id && moved.some((item) => item.kind === "folder" || item.id === id))
    stopSong();
}
