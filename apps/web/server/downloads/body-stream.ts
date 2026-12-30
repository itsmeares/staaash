import type { Readable } from "node:stream";

/**
 * A download nobody reads holds several of these in memory. Half of this costs
 * about a sixth of the download speed; double costs twice the memory.
 */
export const READ_AHEAD_BYTES = 256 * 1024;

/** A paused download holds a file and memory; browsers ask again for the rest. */
const NOBODY_READS_MS = 10 * 60 * 1000;

// Wraps a Node.js Readable as a Web ReadableStream with backpressure and safe error handling.
// Readable.toWeb() does not guard controller.enqueue/close against ERR_INVALID_STATE
// when the consumer cancels mid-stream (common with video range requests).
// Using pull() + pause/resume to avoid unbounded memory growth with large files.
export const nodeBodyStream = (
  readable: Readable,
  signal: AbortSignal,
  extraCleanup?: () => Promise<void> | void,
): ReadableStream<Uint8Array> => {
  let cleanupPromise: Promise<void> | null = null;
  let nobodyReads: NodeJS.Timeout | undefined;
  const cleanup = () => {
    clearTimeout(nobodyReads);
    cleanupPromise ??= Promise.resolve()
      .then(() => extraCleanup?.())
      .then(() => undefined)
      .catch(() => undefined);
    return cleanupPromise;
  };
  const destroy = async () => {
    readable.destroy();
    await cleanup();
  };

  return new ReadableStream<Uint8Array>(
    {
      start(controller) {
        readable.on("data", (chunk: Buffer) => {
          try {
            controller.enqueue(
              new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength),
            );
          } catch {
            void destroy();
            return;
          }
          if ((controller.desiredSize ?? 1) <= 0) {
            readable.pause();
            clearTimeout(nobodyReads);
            nobodyReads = setTimeout(() => {
              controller.error(new Error("The download stopped being read."));
              void destroy();
            }, NOBODY_READS_MS).unref();
          }
        });
        readable.on("end", () => {
          try {
            controller.close();
          } catch {
            // already closed
          }
          void cleanup();
        });
        readable.on("error", (err) => {
          try {
            controller.error(err);
          } catch {
            // already closed/errored
          }
          void cleanup();
        });
        readable.on("close", () => {
          void cleanup();
        });
        signal.addEventListener(
          "abort",
          () => {
            void destroy();
          },
          { once: true },
        );
      },
      pull() {
        clearTimeout(nobodyReads);
        readable.resume();
      },
      cancel() {
        return destroy();
      },
    },
    new ByteLengthQueuingStrategy({ highWaterMark: READ_AHEAD_BYTES }),
  );
};
