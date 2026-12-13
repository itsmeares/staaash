import { createHash, type Hash, randomUUID } from "node:crypto";
import { constants, createWriteStream } from "node:fs";
import {
  type FileHandle,
  open,
  rename,
  rm,
  statfs,
  utimes,
} from "node:fs/promises";
import path from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { setTimeout as sleep } from "node:timers/promises";

import { UploadRateTracker } from "@/lib/transfers/upload-progress";

import type { Api, SmallFile } from "./api";
import { ApiError } from "./api";
import { mtimeMsOf } from "./local";
import { TEMP_PREFIX } from "./names";
import type { PendingUpload, Store } from "./store";

/** Spreads bytes over time so a limit in KB/s holds on average. */
export class Throttle {
  private nextFree = 0;

  constructor(public limitKBps: number | null) {}

  /** `received` bytes already used the network, so a cancel keeps their cost. */
  async take(bytes: number, signal: AbortSignal, received = false) {
    if (!this.limitKBps) return;
    const now = Date.now();
    const start = Math.max(now, this.nextFree);
    const cost = (bytes / (this.limitKBps * 1024)) * 1000;
    this.nextFree = start + cost;
    if (start === now) return;
    try {
      await sleep(start - now, undefined, { signal });
    } catch (error) {
      // Unsent bytes never use the network, so later transfers must not wait.
      if (!received) this.nextFree -= cost;
      throw error;
    }
  }
}

const MiB = 1024 * 1024;

/**
 * The speed limit lets each chunk go at full speed and then holds the next,
 * so with a limit set, chunks of about two seconds at that limit keep every
 * burst short. Each request still ends fast, well inside server timeouts.
 */
const chunkSizeFor = (limitKBps: number | null) =>
  limitKBps
    ? Math.min(32 * MiB, Math.max(MiB, Math.round(limitKBps * 1024 * 2)))
    : undefined;

export class UploadMeter {
  private readonly active = new Set<{ remaining: number }>();
  private bytes = 0;
  private tracker = new UploadRateTracker();
  private timer: NodeJS.Timeout | null = null;
  speed: number | null = null;

  constructor(private readonly changed: () => void) {}

  get remaining() {
    return Array.from(this.active).reduce(
      (sum, upload) => sum + upload.remaining,
      0,
    );
  }

  start(size: number) {
    const upload = { remaining: size };
    this.active.add(upload);
    if (this.active.size === 1) {
      this.bytes = 0;
      this.tracker = new UploadRateTracker();
      this.speed = 0;
      this.timer = setInterval(() => {
        this.speed = this.tracker.record(this.bytes);
        this.changed();
      }, 1000);
      this.changed();
    }
    return {
      completed: (bytes: number) => {
        upload.remaining = Math.max(0, upload.remaining - bytes);
      },
      finish: () => {
        this.active.delete(upload);
        if (this.active.size === 0) {
          if (this.timer) clearInterval(this.timer);
          this.timer = null;
          this.speed = null;
        }
        this.changed();
      },
    };
  }

  add(bytes: number) {
    this.bytes += bytes;
  }
}

/** Up to one session chunk: one request, no session, nothing to resume. */
export const SMALL_UPLOAD_BYTES = 10 * 1024 * 1024;
/**
 * Each lane's size for the "files at once" setting. A big file sends a few
 * chunks at once, so a handful of them fill the line. Small files of one
 * folder go up together, so each place in their lane is one request, capped
 * because each holds up to 32 MiB in memory.
 */
export const lanes = (filesAtOnce: number) => ({
  downloads: filesAtOnce,
  bigUploads: filesAtOnce,
  smallUploads: Math.min(8, filesAtOnce),
});
const CHUNKS_AT_ONCE = 3;

/**
 * Runs `work` over the items of each lane, up to its size at a time, all
 * lanes together. An item that calls `sent` gives its place to the next one
 * while it waits for the server, as long as fewer than the lane's size are
 * already waiting. The first error stops queued items and calls `onFatal`,
 * which ends the running ones. The pool settles only when no worker is still
 * writing, then rethrows that first error.
 */
export const pool = async <T>(
  lanes: { items: T[]; size: number }[],
  work: (item: T, sent: () => void) => Promise<void>,
  onFatal: () => void,
) => {
  let failure: { error: unknown } | null = null;
  const fail = (error: unknown) => {
    if (failure) return;
    failure = { error };
    onFatal();
  };
  const running = new Set<Promise<void>>();
  await Promise.all(
    lanes.flatMap(({ items, size }) => {
      let next = 0;
      let waiting = 0;
      const blocked = new Set<() => void>();
      const take = (item: T) =>
        new Promise<void>((free) => {
          let sent = false;
          let freed = false;
          const tryFree = () => {
            if (!sent || freed || waiting >= size) return;
            freed = true;
            waiting += 1;
            free();
          };
          blocked.add(tryFree);
          const done = work(item, () => {
            sent = true;
            tryFree();
          })
            .catch(fail)
            .finally(() => {
              blocked.delete(tryFree);
              running.delete(done);
              if (!freed) return free();
              waiting -= 1;
              for (const other of blocked) other();
            });
          running.add(done);
        });
      return Array.from({ length: Math.min(size, items.length) }, async () => {
        while (!failure && next < items.length) await take(items[next++]);
      });
    }),
  );
  while (running.size) await Promise.all(running);
  if (failure) throw (failure as { error: unknown }).error;
};

export const freeBytes = async (dir: string) => {
  const stats = await statfs(dir);
  return Number(stats.bavail) * Number(stats.bsize);
};

/**
 * Downloads to a temporary file beside the target and checks it before the
 * caller moves it into place, so a cut-off download never replaces a file.
 * Returns the temporary path; the caller renames or removes it.
 */
export const downloadToTemp = async (input: {
  api: Api;
  fileId: string;
  target: string;
  checksum: string | null;
  size: number | null;
  modifiedAt: number | null;
  throttle: Throttle;
  onBytes: (bytes: number) => void;
  signal: AbortSignal;
}) => {
  const temp = path.join(
    path.dirname(input.target),
    `${TEMP_PREFIX}${randomUUID()}`,
  );
  const hash = createHash("sha256");
  let received = 0;
  let out: ReturnType<typeof createWriteStream> | null = null;
  try {
    const body = await input.api.download(input.fileId, input.signal);
    await pipeline(
      Readable.fromWeb(body as never),
      new Transform({
        transform(chunk: Buffer, _encoding, done) {
          hash.update(chunk);
          received += chunk.length;
          input.onBytes(chunk.length);
          input.throttle
            .take(chunk.length, input.signal, true)
            .then(() => done(null, chunk), done);
        },
      }),
      (out = createWriteStream(temp, { flush: true })),
      { signal: input.signal },
    );
    const digest = hash.digest("hex");
    if (input.checksum ? digest !== input.checksum : received !== input.size) {
      throw new ApiError(0, "The download did not match the server's copy.");
    }
    if (input.modifiedAt !== null) {
      const when = new Date(input.modifiedAt);
      await utimes(temp, when, when);
    }
    return { temp, checksum: digest };
  } catch (error) {
    // The stream opens its file in the background; an abort can land
    // before that, so wait for it to close or the file appears after rm.
    const stream = out as ReturnType<typeof createWriteStream> | null;
    if (stream && !stream.closed) {
      await new Promise<void>((resolve) => stream.once("close", resolve));
    }
    await rm(temp, { force: true });
    throw error;
  }
};

/** Replaces `target` with the checked temporary file in one rename. */
export const moveIntoPlace = async (temp: string, target: string) => {
  try {
    await rename(temp, target);
  } catch (error) {
    await rm(temp, { force: true });
    throw error;
  }
};

/**
 * The upload session for this file: the saved one when it still fits, or a
 * new one the store remembers across restarts.
 */
const sessionFor = async (input: UploadInput, handle: FileHandle) => {
  const { api, store } = input;
  // A session commits to the folder, name and replace choice it was started
  // with, so it is only reused for exactly that.
  const target = JSON.stringify([
    input.folderId,
    input.name,
    input.replace !== null,
  ]);
  let pending: PendingUpload | null = store.pendingUpload(
    input.pairId,
    input.rel,
  );
  if (
    pending &&
    (pending.size !== input.size ||
      pending.mtimeMs !== input.mtimeMs ||
      pending.target !== target)
  ) {
    // The file or the upload changed since: the staged bytes are useless.
    await api.cancelUpload(pending.sessionId).catch(() => {});
    store.deleteUpload(input.pairId, input.rel);
    pending = null;
  }
  let session: Awaited<ReturnType<Api["startUpload"]>> | null = null;
  if (pending) {
    try {
      session = await api.uploadStatus(pending.sessionId, input.signal);
    } catch (error) {
      if (!(error instanceof ApiError) || error.status !== 404) throw error;
      // The server lists only open sessions, so this one may have committed
      // with its answer lost. Asking again replays that commit instead of
      // sending the file, or a conflict copy, a second time.
      const finished = await replayFinish(input, pending.sessionId, handle);
      store.deleteUpload(input.pairId, input.rel);
      if (finished) return finished;
    }
  }
  if (!session) {
    session = await api.startUpload({
      folderId: input.folderId,
      name: input.name,
      size: input.size,
      modifiedAt: input.mtimeMs,
      replace: input.replace !== null,
      chunkSizeBytes: chunkSizeFor(input.throttle.limitKBps),
    });
    store.putUpload({
      pairId: input.pairId,
      rel: input.rel,
      sessionId: session.id,
      size: input.size,
      mtimeMs: input.mtimeMs,
      target,
    });
  }
  return session;
};

/**
 * Sends a file through a resumable upload session. A session survives an app
 * restart: the store remembers it, and only the missing chunks are sent.
 * The file is read once, in order, and hashed on the way; the server checks
 * that checksum before it keeps the file. Returns the committed file.
 */
const sendFile = async (
  input: {
    api: Api;
    store: Store;
    pairId: string;
    rel: string;
    file: string;
    folderId: string;
    name: string;
    size: number;
    mtimeMs: number;
    /** The file id the scan saw, so a file swapped in since is never sent. */
    ino: string;
    /** The server file this upload replaces, as the plan last saw it. */
    replace: { id: string; rev: number } | null;
    throttle: Throttle;
    meter: UploadMeter;
    onBytes: (bytes: number) => void;
    /** Every byte is on the server; only its check is left. */
    onSent?: () => void;
    /** For a small file: the request it goes up in with others. */
    batch?: SmallBatch;
    signal: AbortSignal;
  },
  completed: (bytes: number) => void,
) => {
  // Opened and checked first, so a file that cannot be sent never holds a
  // server session.
  const handle = await openScanned(input);
  try {
    return await sendOpened(input, handle, completed);
  } finally {
    await handle.close();
  }
};

/**
 * How far a stopped upload got with its checksum, so a pause or retry in the
 * same run carries on instead of reading the sent part again. It is used only
 * for the same session and the same file id, size and modified time, the
 * checks a send with no pause relies on too. An app restart starts it over.
 */
const checksums = new Map<
  string,
  {
    sessionId: string;
    ino: string;
    size: number;
    mtimeMs: number;
    hash: Hash;
    hashedBytes: number;
  }
>();

const checksumKey = (input: UploadInput) => `${input.pairId}\0${input.rel}`;

const takeChecksum = (input: UploadInput, sessionId: string) => {
  const saved = checksums.get(checksumKey(input));
  checksums.delete(checksumKey(input));
  const fits =
    saved?.sessionId === sessionId &&
    saved.ino === input.ino &&
    saved.size === input.size &&
    saved.mtimeMs === input.mtimeMs;
  return fits ? saved : { hash: createHash("sha256"), hashedBytes: 0 };
};

// Resume, restart and chunk send share one session.
// fallow-ignore-next-line complexity
const sendOpened = async (
  input: UploadInput,
  handle: FileHandle,
  completed: (bytes: number) => void,
) => {
  const { api, store } = input;
  const session = await sessionFor(input, handle);
  if ("file" in session) return session;
  const chunkSize = session.chunkSizeBytes ?? input.size;
  const done = new Set(session.completedChunks.map((chunk) => chunk.startByte));
  input.onBytes(session.receivedBytes);
  completed(session.receivedBytes);
  const { hash, hashedBytes: resumedAt } = takeChecksum(input, session.id);
  let hashedBytes = resumedAt;
  // A failed chunk stops the rest, even those waiting on the speed limit.
  // Sent chunks stay, so a retry sends only what is missing.
  const stop = new AbortController();
  const signal = AbortSignal.any([input.signal, stop.signal]);
  const sending = new Set<Promise<void>>();
  let failure: { error: unknown } | null = null;
  const fail = (error: unknown) => {
    failure ??= { error };
    stop.abort();
  };
  try {
    // One reader in file order, so a hard disk reads without seeking between
    // chunks. Chunks the server already has are read only for the checksum,
    // and not at all when an earlier try already hashed them.
    for (let start = 0; start < input.size && !failure; start += chunkSize) {
      signal.throwIfAborted();
      const length = Math.min(chunkSize, input.size - start);
      if (start < hashedBytes && done.has(start)) continue;
      const buffer = Buffer.alloc(length);
      const { bytesRead } = await handle.read(buffer, 0, length, start);
      if (bytesRead !== length) {
        throw new ApiError(0, "The file changed while it was uploading.");
      }
      if (start >= hashedBytes) {
        hash.update(buffer);
        hashedBytes = start + length;
      }
      if (done.has(start)) continue;
      while (sending.size >= CHUNKS_AT_ONCE) await Promise.race(sending);
      if (failure) break;
      await input.throttle.take(length, signal);
      const send: Promise<void> = api
        .uploadChunk(
          session.id,
          start,
          buffer,
          input.size,
          progress(input, completed),
          signal,
        )
        .then(() => input.onBytes(length))
        .catch(fail)
        .finally(() => sending.delete(send));
      sending.add(send);
    }
    if (!failure) await assertUnchanged(handle, input);
  } catch (error) {
    fail(error);
  } finally {
    // Nothing still sending outlives the call, so a retry never overlaps it.
    await Promise.all(sending);
  }
  // Kept until the server takes the file, so a failed completion retries
  // without reading the file again either.
  checksums.set(checksumKey(input), {
    sessionId: session.id,
    ino: input.ino,
    size: input.size,
    mtimeMs: input.mtimeMs,
    hash,
    hashedBytes,
  });
  if (failure) throw (failure as { error: unknown }).error;
  // Stopped while the last chunks were sending: the session keeps them, and
  // the next start only finishes it.
  input.signal.throwIfAborted();
  const checksum = hash.copy().digest("hex");
  input.onSent?.();
  const file = (await api.completeUpload(
    session.id,
    checksum,
    input.replace,
  )) as unknown as UploadedFile;
  checksums.delete(checksumKey(input));
  store.deleteUpload(input.pairId, input.rel);
  return { file, checksum };
};

type UploadInput = Parameters<typeof sendFile>[0];

// Where the platform can, a link swapped in for the file is not followed, so
// it is refused even on a disk that gives no file ids. Windows has no such
// flag, and its disks either give ids or cannot hold links.
const READ_NO_LINK = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0);

/** Opens the file the scan saw, before any of its bytes are read. */
const openScanned = async (input: UploadInput) => {
  const handle = await open(input.file, READ_NO_LINK);
  try {
    await assertUnchanged(handle, input);
  } catch (error) {
    await handle.close();
    throw error;
  }
  return handle;
};

/**
 * The opened file must be the one the scan saw, not one swapped in since,
 * such as a link to a file outside the folder. The checksum is taken from the
 * bytes as they were read, so a file written to meanwhile would reach the
 * server torn. Either way it goes again on the next pass.
 */
const assertUnchanged = async (handle: FileHandle, input: UploadInput) => {
  const stats = await handle.stat({ bigint: true });
  if (
    String(stats.ino) !== input.ino ||
    Number(stats.size) !== input.size ||
    mtimeMsOf(stats) !== input.mtimeMs
  ) {
    throw new ApiError(0, "The file changed while it was uploading.");
  }
};

/** Counts sent bytes once, even when a retry sends them again. */
const progress = (input: UploadInput, completed: (bytes: number) => void) => {
  let furthest = 0;
  return (bytes: number, offset: number) => {
    input.meter.add(bytes);
    completed(Math.max(0, offset - furthest));
    furthest = Math.max(furthest, offset);
  };
};

/** Sends a small file in one request. A cut-off one starts over. */
const sendSmall = async (
  input: UploadInput,
  completed: (bytes: number) => void,
) => {
  const { api, store } = input;
  // Left by an older app, or from before the file shrank.
  const pending = store.pendingUpload(input.pairId, input.rel);
  if (pending) {
    await api.cancelUpload(pending.sessionId).catch(() => {});
    store.deleteUpload(input.pairId, input.rel);
  }
  const handle = await openScanned(input);
  let body: Buffer;
  try {
    body = await handle.readFile();
    await assertUnchanged(handle, input);
  } finally {
    await handle.close();
  }
  const checksum = createHash("sha256").update(body).digest("hex");
  input.signal.throwIfAborted();
  await input.throttle.take(body.length, input.signal);
  const sent = progress(input, completed);
  // A retry sends the bytes again; the row only moves forward.
  let shown = 0;
  const show = (upTo: number) => {
    if (upTo > shown) input.onBytes(upTo - shown);
    shown = Math.max(shown, upTo);
  };
  const batch = input.batch ?? new SmallBatch(api, 1);
  const file = await batch.send(
    input.rel,
    input.folderId,
    {
      name: input.name,
      checksum,
      modifiedAt: input.mtimeMs,
      replace: input.replace,
      body,
      onBytes: (bytes, offset) => {
        sent(bytes, offset);
        show(offset);
      },
    },
    input.signal,
  );
  show(body.length);
  return { file: file as unknown as UploadedFile, checksum };
};

/**
 * A whole request of small files was refused for something one file can
 * cause, such as a path too long or no room for all of them: each goes again
 * on its own and gets its own answer.
 */
export class BatchRefused extends Error {
  constructor(readonly refusal: ApiError) {
    super(refusal.message, { cause: refusal });
  }
}

/**
 * Small files of one folder that go up in one request, which the server saves
 * as one change instead of one each. Every member either sends or leaves; the
 * request goes once all of them have.
 */
export class SmallBatch {
  private members: {
    file: SmallFile;
    resolve: (file: UploadedFile) => void;
    reject: (error: unknown) => void;
  }[] = [];
  private arrived = new Set<string>();
  private folderId = "";
  private signal: AbortSignal | null = null;

  constructor(
    private readonly api: Api,
    private readonly size: number,
  ) {}

  send(key: string, folderId: string, file: SmallFile, signal: AbortSignal) {
    const answer = new Promise<UploadedFile>((resolve, reject) =>
      this.members.push({ file, resolve, reject }),
    );
    this.folderId = folderId;
    this.signal = signal;
    this.arrive(key);
    return answer;
  }

  /** A member that sends nothing, so the rest stop waiting for it. */
  leave(key: string) {
    this.arrive(key);
  }

  private arrive(key: string) {
    if (this.arrived.has(key)) return;
    this.arrived.add(key);
    if (this.arrived.size === this.size && this.members.length > 0) {
      void this.flush();
    }
  }

  private async flush() {
    const { members } = this;
    try {
      this.signal?.throwIfAborted();
      const answers = await this.api.uploadSmall(
        this.folderId,
        members.map((member) => member.file),
      );
      members.forEach((member, index) => {
        const answer = answers[index];
        if (answer instanceof ApiError) member.reject(answer);
        else member.resolve(answer as unknown as UploadedFile);
      });
    } catch (error) {
      const refused =
        members.length > 1 &&
        error instanceof ApiError &&
        [400, 413, 507].includes(error.status)
          ? new BatchRefused(error)
          : error;
      for (const member of members) member.reject(refused);
    }
  }
}

/** Sends a file and answers the committed file with the checksum it was sent with. */
export const uploadFile = async (input: UploadInput) => {
  const upload = input.meter.start(input.size);
  try {
    return input.size <= SMALL_UPLOAD_BYTES
      ? await sendSmall(input, upload.completed)
      : await sendFile(input, upload.completed);
  } finally {
    upload.finish();
  }
};

/** The committed file of a finished session, or null when it never finished. */
const replayFinish = async (
  input: UploadInput,
  id: string,
  handle: FileHandle,
) => {
  const hash = createHash("sha256");
  for await (const chunk of handle.createReadStream({
    start: 0,
    autoClose: false,
  })) {
    input.signal.throwIfAborted();
    hash.update(chunk as Buffer);
  }
  input.signal.throwIfAborted();
  const checksum = hash.digest("hex");
  try {
    const file = (await input.api.completeUpload(
      id,
      checksum,
      input.replace,
    )) as unknown as UploadedFile;
    return { file, checksum };
  } catch (error) {
    // Expired, cancelled, or another file's bytes: send it again.
    if (error instanceof ApiError && [400, 404].includes(error.status))
      return null;
    throw error;
  }
};

type UploadedFile = {
  id: string;
  folderId: string | null;
  name: string;
  sizeBytes: number;
  storageRevision: number;
  clientModifiedAt: string | null;
};
