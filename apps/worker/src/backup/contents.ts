import { createHash, randomUUID } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import {
  link,
  lstat,
  mkdir,
  readdir,
  rename,
  rm,
  utimes,
} from "node:fs/promises";
import path from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";

import {
  computeFileSha256,
  syncDirectory,
  syncFile,
} from "@staaash/db/storage-mutation-executor";

const CHECKSUM = /^[0-9a-f]{64}$/;
// Backups share one copy, so a program that saves over a file in one of them
// would change it in all. Windows cannot flush a read-only file.
const COPY_MODE = process.platform === "win32" ? 0o666 : 0o444;

// NTFS stops here, and Node has no name for that error.
const WINDOWS_MAX_NAMES = 1024;

const errorCode = (error: unknown) => (error as NodeJS.ErrnoException).code;

/** Whether a link failed because the file can't have one more name. */
const hasAllNames = async (error: unknown, file: string) =>
  errorCode(error) === "EMLINK" ||
  (errorCode(error) === "UNKNOWN" &&
    (await lstat(file)).nlink >= WINDOWS_MAX_NAMES);

/** Copies one file and returns what was really written. */
export const copyWithChecksum = async (
  source: string,
  target: string,
  signal: AbortSignal,
  mode = COPY_MODE,
) => {
  const hash = createHash("sha256");
  let sizeBytes = 0;
  const { mtime } = await lstat(source);
  await pipeline(
    createReadStream(source, { highWaterMark: 1024 * 1024 }),
    new Transform({
      transform(chunk: Buffer, _encoding, done) {
        hash.update(chunk);
        sizeBytes += chunk.length;
        done(null, chunk);
      },
    }),
    createWriteStream(target, { flags: "wx", mode }),
    { signal },
  );
  await utimes(target, mtime, mtime);
  await syncFile(target);
  return { checksum: hash.digest("hex"), sizeBytes };
};

/**
 * The file contents one drive already holds, by checksum. A content is copied
 * to the drive once. Every backup that needs it links to it, whatever the file
 * is called and wherever it was moved.
 *
 * New contents wait in `incoming` under their checksum until the backup is
 * complete. A name appears there only after its bytes are flushed, so a run
 * that was stopped goes on from what it had copied.
 */
export const openContents = async (
  incoming: string,
  previous: Map<string, string>,
) => {
  await mkdir(incoming, { recursive: true });
  const held = new Map(previous);
  const added = new Map<string, number>();
  for (const name of await readdir(incoming)) {
    const file = path.join(incoming, name);
    if (CHECKSUM.test(name)) {
      held.set(name, file);
      added.set(name, (await lstat(file)).size);
    } else {
      // A copy that was cut off.
      await rm(file, { force: true });
    }
  }

  /** `full` is a content that needs a second copy, though the drive holds it. */
  const add = async (source: string, signal: AbortSignal, full?: string) => {
    const part = path.join(incoming, `${randomUUID()}.part`);
    try {
      const copied = await copyWithChecksum(source, part, signal);
      // The database did not know this content, or had it wrong.
      if (held.has(copied.checksum) && copied.checksum !== full) {
        await rm(part);
        return copied;
      }
      let target = part;
      // A second copy keeps its own name. The first one is still in use, and
      // Windows may not let go of it.
      if (copied.checksum !== full) {
        target = path.join(incoming, copied.checksum);
        await rename(part, target);
      }
      held.set(copied.checksum, target);
      added.set(
        copied.checksum,
        (added.get(copied.checksum) ?? 0) + copied.sizeBytes,
      );
      return copied;
    } catch (error) {
      await rm(part, { force: true }).catch(() => undefined);
      throw error;
    }
  };

  return {
    has: (checksum: string) => held.has(checksum),
    /** Where the drive has this content. */
    pathOf: (checksum: string) => held.get(checksum),
    add: (source: string, signal: AbortSignal) => add(source, signal),
    /** What the drive did not have before this backup. */
    addedBytes: () => [...added.values()].reduce((sum, size) => sum + size, 0),
    /** Forgets a content whose copy on the drive is damaged. */
    drop: (checksum: string) => held.delete(checksum),
    /** Whether the copy on the drive still has the bytes it was saved with. */
    isIntact: async (checksum: string, signal: AbortSignal) => {
      const found = await computeFileSha256(held.get(checksum)!, signal).catch(
        () => null,
      );
      // Stopped halfway says nothing about the copy.
      signal.throwIfAborted();
      return found === checksum;
    },
    /** False when the copy is gone from the backup folder, or damaged. */
    linkTo: async (checksum: string, target: string, signal: AbortSignal) => {
      const source = held.get(checksum)!;
      try {
        await link(source, target);
      } catch (error) {
        if (errorCode(error) === "ENOENT") return false;
        // A file can have 65,000 names on ext4 and 1,024 on Windows, and many
        // equal files in many backups get there. A second copy starts a new
        // count. It waits with the new contents, because a retry empties the
        // folder that `target` is in.
        if (!(await hasAllNames(error, source))) throw error;
        const copied = await add(source, signal, checksum);
        if (copied.checksum !== checksum) return false;
        await link(held.get(checksum)!, target);
      }
      return true;
    },
  };
};

export type Contents = Awaited<ReturnType<typeof openContents>>;

/** Makes folders once each, and flushes them all at the end. */
export const folderMaker = () => {
  const made = new Set<string>();
  const make = async (folder: string) => {
    if (made.has(folder)) return;
    // mkdir also makes the missing folders above, and names the first of them.
    const first = await mkdir(folder, { recursive: true });
    made.add(folder);
    if (!first) return;
    // Windows writes that name in its long form, \\?\C:\..., so names are not
    // compared as they are. Each step up is shorter, so this always ends.
    const top = path.toNamespacedPath(first).length;
    let above = folder;
    while (path.toNamespacedPath(above).length > top) {
      above = path.dirname(above);
      made.add(above);
    }
  };
  return {
    make,
    flush: async () => {
      // Backwards by name, so a folder comes before the one that holds it.
      for (const folder of [...made].sort().reverse())
        await syncDirectory(folder);
    },
  };
};

/** How much space deleting these folders would really give back. */
export const bytesOnlyIn = async (folders: string[]) => {
  const files = new Map<
    string,
    { size: bigint; names: bigint; seen: bigint }
  >();
  const walk = async (folder: string): Promise<void> => {
    for (const entry of await readdir(folder, { withFileTypes: true })) {
      const item = path.join(folder, entry.name);
      if (entry.isDirectory()) {
        await walk(item);
        continue;
      }
      const info = await lstat(item, { bigint: true });
      const file = files.get(String(info.ino));
      if (file) file.seen += 1n;
      else
        files.set(String(info.ino), {
          size: info.size,
          names: info.nlink,
          seen: 1n,
        });
    }
  };
  for (const folder of folders) await walk(folder);
  let bytes = 0n;
  // A file with a name in another backup stays when these are gone.
  for (const file of files.values())
    if (file.seen === file.names) bytes += file.size;
  return bytes;
};
