import {
  isMainThread,
  parentPort,
  Worker,
  workerData,
} from "node:worker_threads";

import { readCardPicture, type CardPicture } from "./model-picture.js";

const DRAW_TIMEOUT_MS = 30_000;

/** Nothing to show, or the model cannot be drawn; trying again won't help. */
export class CardPictureError extends Error {}

type Job = { cardPicture?: { filePath: string; fileName: string } };

// This same file runs as the thread.
const job = (workerData as Job | null)?.cardPicture;
if (!isMainThread && job) {
  parentPort!.postMessage(await readCardPicture(job.filePath, job.fileName));
}

/**
 * Runs `readCardPicture` on its own thread, so a big model cannot hold up
 * the worker's other jobs, and stops it after 30 seconds.
 */
export const readCardPictureInThread = (
  filePath: string,
  fileName: string,
  signal: AbortSignal,
) =>
  new Promise<CardPicture>((resolve, reject) => {
    signal.throwIfAborted();
    const thread = new Worker(new URL(import.meta.url), {
      workerData: { cardPicture: { filePath, fileName } },
    });
    const stop = (error: unknown) => {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      void thread.terminate();
      reject(error);
    };
    const onAbort = () => stop(signal.reason);
    const timer = setTimeout(
      () =>
        stop(
          new CardPictureError(
            "Drawing this model took longer than 30 seconds.",
          ),
        ),
      DRAW_TIMEOUT_MS,
    );
    signal.addEventListener("abort", onAbort, { once: true });
    thread.once("message", (picture: CardPicture | null) => {
      if (!picture) {
        stop(new CardPictureError("No picture in this file."));
        return;
      }
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      resolve(picture);
    });
    // A broken file throws a plain error. System errors carry a string code
    // (EIO, EMFILE, ERR_WORKER_OUT_OF_MEMORY) and may pass on a retry.
    thread.once("error", (error: Error & { code?: unknown }) =>
      stop(
        typeof error.code === "string"
          ? error
          : new CardPictureError(error.message),
      ),
    );
    thread.once("exit", (code) =>
      stop(new Error(`The drawing thread stopped with code ${code}.`)),
    );
  });
