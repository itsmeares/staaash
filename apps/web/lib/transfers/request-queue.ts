// Client-side transfer concurrency control + retry-with-backoff.
//
// Browsers cap HTTP/1.1 connections at 6 per origin. A chunked upload sending
// 10 MB PATCHes can saturate that pool and starve archive-status polling or
// short-lived downloads, surfacing as "NetworkError when attempting to fetch
// resource." This module gates upload requests through a Lane (concurrency:
// UPLOAD_CONCURRENCY) so a handful of slots stay free for everything else.
// HTTP/2 and 3 carry every request on one connection without that cap, so
// uploads there send more at once.

import { serverAnswers, waitForServer } from "./connection";

const multiplexed = /^h[23]$/.test(
  (
    performance.getEntriesByType("navigation")[0] as
      | PerformanceNavigationTiming
      | undefined
  )?.nextHopProtocol ?? "",
);
const UPLOAD_CONCURRENCY = multiplexed ? 6 : 3;
const POLL_CONCURRENCY = 4;

class Lane {
  private running = 0;
  private pending: Array<() => void> = [];

  constructor(public concurrency: number) {}

  acquire(signal?: AbortSignal): Promise<() => void> {
    return new Promise((resolve, reject) => {
      const tryStart = () => {
        if (this.running < this.concurrency) {
          this.running++;
          let released = false;
          const release = () => {
            if (released) return;
            released = true;
            this.running--;
            const next = this.pending.shift();
            if (next) next();
          };
          resolve(release);
          return true;
        }
        return false;
      };

      if (tryStart()) return;

      const onAbort = () => {
        const idx = this.pending.indexOf(slot);
        if (idx >= 0) this.pending.splice(idx, 1);
        reject(abortError());
      };

      const slot = () => {
        if (signal?.aborted) {
          // Drained but already aborted — promote the next waiter.
          reject(abortError());
          const next = this.pending.shift();
          if (next) next();
          return;
        }
        signal?.removeEventListener("abort", onAbort);
        tryStart();
      };

      if (signal) {
        if (signal.aborted) {
          reject(abortError());
          return;
        }
        signal.addEventListener("abort", onAbort, { once: true });
      }
      this.pending.push(slot);
    });
  }
}

const uploadLane = new Lane(UPLOAD_CONCURRENCY);
const pollLane = new Lane(POLL_CONCURRENCY);

export type TransferLane = "upload" | "poll";

function laneFor(lane: TransferLane): Lane {
  return lane === "upload" ? uploadLane : pollLane;
}

export async function withTransferSlot<T>(
  lane: TransferLane,
  fn: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  const release = await laneFor(lane).acquire(signal);
  try {
    return await fn();
  } finally {
    release();
  }
}

// ---------------------------------------------------------------------------
// Retry-with-backoff fetch
// ---------------------------------------------------------------------------

type RetryOptions = {
  retries?: number;
  backoffMs?: number;
  signal?: AbortSignal;
};

export type FetchRetryOptions = RetryOptions & {
  shouldRetry?: (res: Response) => boolean;
};

const MAX_BACKOFF_MS = 8_000;

/** Tries again after a lost connection or a server error, waiting longer each time. */
async function withRetry<T extends { status: number }>(
  run: () => Promise<T>,
  { retries = 3, backoffMs = 500, signal }: RetryOptions,
  shouldRetry: (result: T) => boolean = ({ status }) => status >= 500,
): Promise<T> {
  for (let attempt = 0; ; attempt += 1) {
    throwIfAborted(signal);
    try {
      const result = await run();
      // 507 is a full disk: sending the same bytes again cannot help.
      if (attempt >= retries || result.status === 507 || !shouldRetry(result)) {
        return result;
      }
    } catch (error) {
      // A TypeError is how a browser says the network failed.
      if (
        signal?.aborted ||
        !(error instanceof TypeError) ||
        attempt >= retries
      )
        throw error;
    }
    await delay(backoffFor(backoffMs, attempt), signal);
  }
}

export const fetchWithRetry = (
  input: RequestInfo | URL,
  init: RequestInit | undefined,
  { shouldRetry, ...options }: FetchRetryOptions = {},
): Promise<Response> =>
  withRetry(
    () => fetch(input, { ...init, signal: options.signal }),
    options,
    shouldRetry,
  );

export async function readResponseError(
  response: Response,
  fallback: string,
): Promise<string> {
  const data = (await response.json().catch(() => ({}))) as {
    error?: string;
  };
  return data.error ?? fallback;
}

// ---------------------------------------------------------------------------
// Queued + retried fetch convenience
// ---------------------------------------------------------------------------

export function queuedFetch(
  lane: TransferLane,
  input: RequestInfo | URL,
  init: RequestInit | undefined,
  opts: FetchRetryOptions = {},
): Promise<Response> {
  const run = () => fetchWithRetry(input, init, opts);
  return withTransferSlot(
    lane,
    lane === "upload" ? () => throughLostConnections(run, opts.signal) : run,
    opts.signal,
  );
}

/** What a proxy answers while the server is away. Cloudflare has its own. */
const isGatewayStatus = (status: number) =>
  (status >= 502 && status <= 504) || (status >= 520 && status <= 530);

/**
 * Sends again once the server is back, however long that takes. A request the
 * server refuses while it is up still fails, after one more try.
 */
// Lost, refused and cancelled requests each end differently.
// fallow-ignore-next-line complexity
async function throughLostConnections<T extends { status: number }>(
  run: () => Promise<T>,
  signal: AbortSignal | undefined,
): Promise<T> {
  for (let again = false; ; again = true) {
    try {
      const result = await run();
      if (!isGatewayStatus(result.status) || (await serverAnswers())) {
        return result;
      }
    } catch (error) {
      if (signal?.aborted || !(error instanceof TypeError)) throw error;
      if (await serverAnswers()) {
        if (again) throw error;
        continue;
      }
    }
    await untilAborted(waitForServer(), signal);
  }
}

function untilAborted<T>(promise: Promise<T>, signal: AbortSignal | undefined) {
  if (!signal) return promise;
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(abortError());
    if (signal.aborted) return onAbort();
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(resolve, reject).finally(() => {
      signal.removeEventListener("abort", onAbort);
    });
  });
}

// ---------------------------------------------------------------------------
// XHR adapter — keeps progress events for single-file uploads while still
// participating in the upload concurrency budget.
// ---------------------------------------------------------------------------

let wireBytes = 0;

/** Bytes every upload together has put on the wire; only ever grows. */
export const uploadedWireBytes = () => wireBytes;

type XhrUploadOptions = RetryOptions & {
  url: string;
  method?: string;
  /** A function is called when the request's turn comes, and on each retry. */
  body: XMLHttpRequestBodyInit | (() => XMLHttpRequestBodyInit);
  onProgress?: (loaded: number, total: number) => void;
  headers?: Record<string, string>;
};

export type XhrUploadResult = {
  status: number;
  responseText: string;
};

export function queuedXhrUpload(
  opts: XhrUploadOptions,
): Promise<XhrUploadResult> {
  return withTransferSlot(
    "upload",
    () =>
      throughLostConnections(
        () => withRetry(() => runXhrUpload(opts), opts),
        opts.signal,
      ),
    opts.signal,
  );
}

function runXhrUpload(opts: XhrUploadOptions): Promise<XhrUploadResult> {
  return new Promise<XhrUploadResult>((resolve, reject) => {
    if (opts.signal?.aborted) {
      reject(abortError());
      return;
    }
    const xhr = new XMLHttpRequest();
    const onAbort = () => xhr.abort();
    opts.signal?.addEventListener("abort", onAbort, { once: true });

    let counted = 0;
    xhr.upload.onprogress = (ev) => {
      wireBytes += ev.loaded - counted;
      counted = ev.loaded;
      if (ev.lengthComputable) opts.onProgress?.(ev.loaded, ev.total);
    };
    xhr.onload = () => {
      opts.signal?.removeEventListener("abort", onAbort);
      resolve({ status: xhr.status, responseText: xhr.responseText });
    };
    xhr.onerror = () => {
      opts.signal?.removeEventListener("abort", onAbort);
      reject(new TypeError("Network request failed"));
    };
    xhr.onabort = () => {
      opts.signal?.removeEventListener("abort", onAbort);
      reject(abortError());
    };

    xhr.open(opts.method ?? "POST", opts.url);
    xhr.setRequestHeader("Accept", "application/json");
    if (opts.headers) {
      for (const [k, v] of Object.entries(opts.headers)) {
        xhr.setRequestHeader(k, v);
      }
    }
    xhr.send(typeof opts.body === "function" ? opts.body() : opts.body);
  });
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function abortError(): DOMException {
  return new DOMException("Aborted", "AbortError");
}

function throwIfAborted(signal: AbortSignal | undefined) {
  if (signal?.aborted) throw abortError();
}

function backoffFor(baseMs: number, attempt: number): number {
  const exp = Math.min(baseMs * 2 ** attempt, MAX_BACKOFF_MS);
  return exp + Math.random() * 250;
}

function delay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortError());
      return;
    }
    const t = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(t);
      reject(abortError());
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}
