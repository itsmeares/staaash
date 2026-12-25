import { contentDisposition } from "@/server/downloads/content-disposition";
import { servedMimeType } from "@/server/downloads/served-type";
import { createHash } from "node:crypto";
import { open } from "node:fs/promises";
import { pipeline, Transform } from "node:stream";

import { nodeBodyStream } from "@/server/downloads/body-stream";
import type { FileHandle } from "node:fs/promises";

// One check per malformed Range header shape, in RFC order.
// fallow-ignore-next-line complexity
export const parseSingleByteRange = (
  rangeHeader: string,
  size: number,
  /** How much a range without an end gets. The browser asks for more later. */
  openEndedBytes = size,
): { start: number; end: number } | null => {
  if (!rangeHeader.startsWith("bytes=")) return null;
  const part = rangeHeader.slice("bytes=".length).trim();
  // Whole byte numbers only: one range, no fractions or signs.
  if (!/^\d*-\d*$/.test(part)) return null;
  const [s, e] = part.split("-", 2);
  if (s === undefined || e === undefined) return null;
  if (s === "") {
    const suffix = Number(e);
    if (!Number.isFinite(suffix) || suffix <= 0 || size === 0) return null;
    return { start: Math.max(size - suffix, 0), end: size - 1 };
  }
  const start = Number(s);
  if (!Number.isFinite(start) || start < 0 || start >= size) return null;
  const end = Math.min(
    e === "" ? start + openEndedBytes - 1 : Number(e),
    size - 1,
  );
  if (!Number.isFinite(end) || end < start) return null;
  return { start, end };
};

/**
 * Passes the bytes on but holds the last chunk back until their SHA-256
 * matches, so a client never finishes saving bytes that changed on disk.
 */
const holdBackUntilChecked = (checksum: string) => {
  const hash = createHash("sha256");
  let held: Buffer | undefined;
  return new Transform({
    transform(chunk: Buffer, _encoding, done) {
      hash.update(chunk);
      const ready = held;
      held = chunk;
      done(null, ready);
    },
    flush(done) {
      if (hash.digest("hex") === checksum.toLowerCase()) {
        done(null, held);
        return;
      }
      console.warn(
        "[downloads] Stopped a download whose bytes changed on disk.",
      );
      done(new Error("The stored bytes do not match their checksum."));
    },
  });
};

/**
 * One range of the file's bytes, checked when a checksum covers exactly that
 * range; the handle closes when done. A client that hangs up mid-download
 * must not take the server down with it.
 */
const streamFile = (
  fileHandle: FileHandle,
  signal: AbortSignal,
  range: { start: number; end: number },
  checksum?: string | null,
) => {
  const bytes = fileHandle.createReadStream({
    ...range,
    highWaterMark: 512 * 1024,
    autoClose: false,
  });
  const body = checksum
    ? pipeline(bytes, holdBackUntilChecked(checksum), () => {})
    : bytes;
  return nodeBodyStream(body, signal, () => fileHandle.close());
};

/**
 * The whole file (no range asked), one range of it, or 416 when the range
 * can't be served. `range` is null for a range header that didn't parse.
 */
export const respondWithFile = (
  fileHandle: FileHandle,
  sizeBytes: number,
  headers: Record<string, string>,
  range: { start: number; end: number } | null | undefined,
  signal: AbortSignal,
  checksum?: string | null,
) => {
  if (range === undefined) {
    // Only the recorded size: a file that grew since its size was checked
    // must not send bytes past Content-Length.
    const whole = sizeBytes > 0 ? { start: 0, end: sizeBytes - 1 } : null;
    if (!whole) void fileHandle.close().catch(() => {});
    return new Response(
      whole && streamFile(fileHandle, signal, whole, checksum),
      {
        status: 200,
        headers: { ...headers, "content-length": String(sizeBytes) },
      },
    );
  }
  if (range === null) {
    void fileHandle.close().catch(() => {});
    return new Response("Range not satisfiable.", {
      status: 416,
      headers: {
        "cache-control": "no-store",
        "content-range": `bytes */${sizeBytes}`,
        "content-type": "text/plain; charset=utf-8",
      },
    });
  }
  const { start, end } = range;
  return new Response(streamFile(fileHandle, signal, range), {
    status: 206,
    headers: {
      ...headers,
      "content-length": String(end - start + 1),
      "content-range": `bytes ${start}-${end}/${sizeBytes}`,
    },
  });
};

/**
 * A download of stored bytes, or null when the file on disk is not the size
 * its record says. With a checksum, a whole download also fails at the end
 * when the bytes changed.
 */
export const createRangeResponseFromHandle = async (
  request: Request,
  fileHandle: FileHandle,
  sizeBytes: number,
  mimeType: string,
  fileName: string,
  checksum?: string | null,
): Promise<Response | null> => {
  if ((await fileHandle.stat()).size !== sizeBytes) {
    await fileHandle.close().catch(() => {});
    return null;
  }
  const rangeHeader = request.headers.get("range");
  const baseHeaders: Record<string, string> = {
    "content-disposition": contentDisposition("attachment", fileName),
    "content-type": servedMimeType(mimeType),
    "accept-ranges": "bytes",
    "x-content-type-options": "nosniff",
  };

  return respondWithFile(
    fileHandle,
    sizeBytes,
    baseHeaders,
    rangeHeader ? parseSingleByteRange(rangeHeader, sizeBytes) : undefined,
    request.signal,
    checksum,
  );
};

/** As `createRangeResponseFromHandle`, and null when the file can't be opened. */
export const createRangeResponseFromPath = async (
  request: Request,
  storagePath: string,
  sizeBytes: number,
  mimeType: string,
  fileName: string,
  options: {
    checksum?: string | null;
    onMissingStorageObject?: () => Promise<void> | void;
  } = {},
): Promise<Response | null> => {
  let fileHandle: FileHandle;
  try {
    fileHandle = await open(storagePath, "r");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (code === "ENOENT" || code === "EISDIR") {
      await options.onMissingStorageObject?.();
    }
    return null;
  }
  try {
    return await createRangeResponseFromHandle(
      request,
      fileHandle,
      sizeBytes,
      mimeType,
      fileName,
      options.checksum,
    );
  } catch (error) {
    await fileHandle.close().catch(() => {});
    throw error;
  }
};
