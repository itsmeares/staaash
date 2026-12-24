import { useRef, useSyncExternalStore, type SetStateAction } from "react";

/** One file on its way to the drive, from a member or a link's visitor. */
export type TransferFile = {
  key: string;
  name: string;
  file: File;
  status: "waiting" | "sending" | "sent" | "failed";
  sentBytes: number;
  /** What happens to it besides sending, such as "Verifying upload…". */
  note?: string;
  error?: string;
};

export const isUnderWay = ({ status }: TransferFile) =>
  status === "waiting" || status === "sending";

const PUBLISH_MS = 200;

/**
 * The files being sent live outside React state: progress changes them many
 * times a second. Listeners hear about it a few times a second at most, and
 * only the parts that show progress draw again.
 */
export function createTransferStore<T extends TransferFile>() {
  let files: T[] = [];
  let shown = files;
  let publishedAt = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const listeners = new Set<() => void>();
  const publish = () => {
    timer = undefined;
    publishedAt = Date.now();
    shown = files;
    for (const listener of listeners) listener();
  };
  const set = (next: SetStateAction<T[]>) => {
    files = typeof next === "function" ? next(files) : next;
    if (timer) return;
    const wait = publishedAt + PUBLISH_MS - Date.now();
    if (wait <= 0) publish();
    else timer = setTimeout(publish, wait);
  };
  return {
    get: () => files,
    /** What the screen shows; the same array until the next publish. */
    snapshot: () => shown,
    set,
    patch: (keys: Iterable<string>, change: (file: T) => Partial<T>) => {
      const changed = new Set(keys);
      set((current) =>
        current.map((file) =>
          changed.has(file.key) ? { ...file, ...change(file) } : file,
        ),
      );
    },
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
  };
}

export type TransferStore<T extends TransferFile> = ReturnType<
  typeof createTransferStore<T>
>;

/** Reads part of the list, and draws again only when that part changes. */
export function useTransfers<T extends TransferFile, Part>(
  store: TransferStore<T>,
  select: (files: T[]) => Part,
  isEqual: (a: Part, b: Part) => boolean = Object.is,
) {
  const last = useRef<{ value: Part } | null>(null);
  const read = () => {
    const next = select(store.snapshot());
    if (last.current && isEqual(last.current.value, next)) {
      return last.current.value;
    }
    last.current = { value: next };
    return next;
  };
  return useSyncExternalStore(store.subscribe, read, read);
}

/**
 * What cancelling some files does to the request that carries them. Stopping a
 * group sends the others again from the start, so it carries on and the
 * cancelled file goes to the trash when it lands. A replacement can't be taken
 * back that way. A file sent on its own may still be saved after its last byte.
 */
export function cancelInRequest(
  members: Array<TransferFile & { replace?: unknown }>,
  leaving: ReadonlySet<string>,
  isGroup: boolean,
  /** The server got every byte once and may have saved them already. */
  sentBefore = false,
): "carry on" | "stop" | "stop, may be saved" {
  const dropped = members.filter(({ key }) => leaving.has(key));
  const alone = dropped.length === members.length;
  const allSent =
    sentBefore || members.every((file) => file.sentBytes >= file.file.size);
  if (isGroup) {
    const replaces = dropped.some((file) => file.replace);
    return !allSent && (alone || replaces) ? "stop" : "carry on";
  }
  if (!alone) return "carry on";
  return allSent && members[0]?.status === "sending"
    ? "stop, may be saved"
    : "stop";
}

/** Everything the card says about the files, worked out in one pass. */
export function summarize<T extends TransferFile>(files: T[]) {
  const by = {
    waiting: [] as T[],
    sending: [] as T[],
    sent: [] as T[],
    failed: [] as T[],
  };
  let totalBytes = 0;
  let failedBytes = 0;
  let sentBytes = 0;
  let through = 0;
  for (const file of files) {
    by[file.status].push(file);
    if (file.status === "failed") {
      failedBytes += file.file.size;
      continue;
    }
    totalBytes += file.file.size;
    sentBytes += Math.min(file.sentBytes, file.file.size);
    if (
      file.status === "sent" ||
      (file.status === "sending" && file.sentBytes >= file.file.size)
    )
      through += 1;
  }
  const count = files.length - by.failed.length;
  return {
    ...by,
    busy: by.waiting.length + by.sending.length > 0,
    /** How many files are not failed, and which of them is on its way. */
    count,
    position: Math.min(count, through + 1),
    totalBytes: count ? totalBytes : failedBytes,
    sentBytes,
    percent: totalBytes
      ? Math.min(100, Math.floor((sentBytes / totalBytes) * 100))
      : 0,
  };
}

export type TransferSummary = ReturnType<typeof summarize>;

export const countFiles = (count: number) =>
  `${count.toLocaleString("en")} ${count === 1 ? "file" : "files"}`;

/** The one line that says where the upload stands. */
export function headline(summary: TransferSummary) {
  const { busy, count, position, sent, failed } = summary;
  if (busy) {
    return count === 1
      ? "Uploading 1 file"
      : `Uploading ${position.toLocaleString("en")} of ${count.toLocaleString("en")}`;
  }
  if (!failed.length) return `${countFiles(sent.length)} uploaded`;
  return sent.length
    ? `${sent.length.toLocaleString("en")} uploaded, ${failed.length.toLocaleString("en")} failed`
    : `${countFiles(failed.length)} didn't upload`;
}

const span = (value: number, unit: string) =>
  `${value} ${value === 1 ? unit : `${unit}s`} left`;

/** Rounded, so the words don't change on every update. */
export function timeLeft(seconds: number) {
  if (seconds < 5) return "Almost done";
  if (seconds <= 55) return span(Math.ceil(seconds / 5) * 5, "second");
  const minutes = Math.max(1, Math.round(seconds / 60));
  if (minutes < 60) return span(minutes, "minute");
  const hours = Math.round(minutes / 60);
  return hours < 24 ? span(hours, "hour") : span(Math.round(hours / 24), "day");
}

const PLACES = 4;

/**
 * The files in the open list's few places. A place keeps its file until that
 * file is through or gone, then takes the next one, so rows never move.
 */
export function refillPlaces(before: string[], files: TransferFile[]) {
  const byKey = new Map(files.map((file) => [file.key, file]));
  const size = Math.min(
    PLACES,
    files.filter((file) => file.status !== "failed").length,
  );
  // With fewer places than before, the files that are left move up.
  const places =
    before.length > size
      ? before.filter((key) => {
          const file = byKey.get(key);
          return file && file.status !== "failed";
        })
      : before;
  const onTheWire = (file: TransferFile | undefined) =>
    file?.status === "sending" && file.sentBytes < file.file.size;
  const taken = new Set(places.filter((key) => onTheWire(byKey.get(key))));
  const free = (file: TransferFile) => !taken.has(file.key);
  const moving = files.filter((file) => onTheWire(file) && free(file));
  const waiting = files.filter(
    (file) => file.status === "waiting" && !places.includes(file.key),
  );
  const rest = files.filter(
    (file) => file.status !== "failed" && !places.includes(file.key),
  );
  return Array.from({ length: size }, (_, place) => {
    const key = places[place];
    const current = key === undefined ? undefined : byKey.get(key);
    const stays = current && current.status !== "failed" ? key : undefined;
    if (stays && taken.has(stays)) return stays;
    const next =
      moving.shift()?.key ??
      stays ??
      waiting.shift()?.key ??
      rest.find(free)?.key;
    if (next) taken.add(next);
    return next;
  }).filter((key) => key !== undefined);
}
