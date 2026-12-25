import {
  queuedFetch,
  queuedXhrUpload,
  readResponseError,
} from "./request-queue";

/** The server answered and refused, so the outcome is known. */
export class UploadRefusedError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

/** A JSON step of an upload; by default sent again only when the server asks. */
export const postUploadJson = async <T>(
  url: string,
  body: unknown,
  {
    fallback,
    idempotencyKey,
    signal,
    shouldRetry = (response) => response.headers.has("retry-after"),
  }: {
    /** What to say when the server gives no reason. */
    fallback: string;
    /** Kept over every retry, which then gets back what the first try made. */
    idempotencyKey?: string;
    signal?: AbortSignal;
    shouldRetry?: (response: Response) => boolean;
  },
): Promise<T> => {
  const response = await queuedFetch(
    "upload",
    url,
    {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
        ...(idempotencyKey ? { "Idempotency-Key": idempotencyKey } : {}),
      },
      body: JSON.stringify(body),
    },
    { signal, shouldRetry },
  );
  if (!response.ok) {
    throw new UploadRefusedError(
      await readResponseError(response, fallback),
      response.status,
    );
  }
  return (await response.json()) as T;
};

/** Sends the bytes from `start` up to `end` of a file to its upload session. */
export const sendChunk = async (
  url: string,
  file: File,
  { start, end }: { start: number; end: number },
  options: {
    fallback: string;
    signal: AbortSignal;
    onProgress: (loaded: number) => void;
  },
) => {
  const { status, responseText } = await queuedXhrUpload({
    url,
    method: "PATCH",
    headers: {
      "Content-Type": "application/octet-stream",
      "Content-Range": `bytes ${start}-${end - 1}/${file.size}`,
    },
    body: file.slice(start, end),
    signal: options.signal,
    onProgress: options.onProgress,
  });
  if (status >= 200 && status < 300) return;
  let message = options.fallback;
  try {
    message = JSON.parse(responseText)?.error ?? message;
  } catch {
    // Not JSON: keep the plain message.
  }
  throw new Error(message);
};
