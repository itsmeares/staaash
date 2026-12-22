import { appPath } from "@/lib/app-path";
import { randomClientId } from "@/lib/client-id";
import { hashFileInBackground } from "@/lib/transfers/background-checksum";
import {
  queuedFetch,
  queuedXhrUpload,
  readResponseError,
} from "@/lib/transfers/request-queue";

// A visitor's browser sends each file in pieces to the link's own upload
// routes, then sends the file's SHA-256 so the server can check every byte.

const uploadsPath = (token: string) =>
  `/s/${encodeURIComponent(token)}/uploads`;

/** The server answered, so the outcome is known. */
class LinkUploadError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

const outcomeUnknown = (error: unknown) =>
  !(error instanceof LinkUploadError) || error.status >= 500;

// A file whose completion was sent but never answered. Trying it again asks
// the same session, which answers a finished upload without saving it twice.
const unanswered = new WeakMap<
  File,
  { sessionPath: string; expectedChecksum: string }
>();

// A file whose start was never answered. Trying it again sends the same key,
// so the server gives back that session instead of holding the room twice.
const startKeys = new WeakMap<File, string>();

const postJson = async <T>(
  path: string,
  body: unknown,
  signal?: AbortSignal,
  idempotencyKey = randomClientId(),
): Promise<T> => {
  const response = await queuedFetch(
    "upload",
    appPath(path),
    {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
        // The same key on every retry: a retry gets back what the first try made.
        "Idempotency-Key": idempotencyKey,
      },
      body: JSON.stringify(body),
    },
    {
      retries: 3,
      backoffMs: 500,
      signal,
      shouldRetry: (response) => response.headers.has("retry-after"),
    },
  );
  if (!response.ok) {
    throw new LinkUploadError(
      await readResponseError(response, "Something went wrong. Try again."),
      response.status,
    );
  }
  return (await response.json()) as T;
};

/** Where the files go: the sender's folder, and any folders being sent. */
export const prepareLinkUpload = (
  token: string,
  senderName: string,
  paths: string[],
  folderId?: string,
) =>
  postJson<{
    folderId: string;
    folders: Array<{ path: string; folderId: string }>;
  }>(`${uploadsPath(token)}/prepare`, { senderName, paths, folderId });

type Send = {
  file: File;
  signal: AbortSignal;
  onProgress: (sentBytes: number) => void;
};

/** True when an earlier try of this file turns out to have been saved. */
const askAgain = async ({ file, signal, onProgress }: Send) => {
  const earlier = unanswered.get(file);
  if (!earlier) return false;
  try {
    await postJson(
      `${earlier.sessionPath}/complete`,
      { expectedChecksum: earlier.expectedChecksum },
      signal,
    );
  } catch (error) {
    if (signal.aborted || outcomeUnknown(error)) throw error;
    // That session was never saved: send the file again from the start.
    unanswered.delete(file);
    return false;
  }
  unanswered.delete(file);
  onProgress(file.size);
  return true;
};

/** Sends every byte and returns the file's SHA-256. */
const sendChunks = async (
  sessionPath: string,
  chunkSize: number,
  { file, signal, onProgress }: Send,
) => {
  // A failed piece stops the check too, so a retry never runs two.
  const hashing = new AbortController();
  const stopHashing = () => hashing.abort();
  signal.addEventListener("abort", stopHashing, { once: true });
  const checksum = hashFileInBackground(file, hashing.signal);
  // Awaited after the last piece; this only keeps an early failure quiet.
  checksum.catch(() => undefined);
  try {
    for (let start = 0; start < file.size; start += chunkSize) {
      const end = Math.min(start + chunkSize, file.size);
      const result = await queuedXhrUpload({
        url: appPath(sessionPath),
        method: "PATCH",
        headers: {
          "Content-Type": "application/octet-stream",
          "Content-Range": `bytes ${start}-${end - 1}/${file.size}`,
        },
        body: file.slice(start, end),
        signal,
        onProgress: (loaded) => onProgress(start + loaded),
        retries: 3,
        backoffMs: 500,
      });
      if (result.status < 200 || result.status >= 300) {
        let message = "The upload stopped. Try again.";
        try {
          message = JSON.parse(result.responseText)?.error ?? message;
        } catch {
          // Not JSON: keep the plain message.
        }
        throw new Error(message);
      }
    }
    onProgress(file.size);
    return await checksum;
  } finally {
    signal.removeEventListener("abort", stopHashing);
    hashing.abort();
  }
};

export const sendLinkFile = async ({
  token,
  folderId,
  ...send
}: Send & { token: string; folderId: string }) => {
  if (await askAgain(send)) return;
  const { file, signal } = send;
  const base = uploadsPath(token);
  const startKey = startKeys.get(file) ?? randomClientId();
  startKeys.set(file, startKey);
  const session = await postJson<{ id: string; chunkSizeBytes: number | null }>(
    base,
    {
      folderId,
      originalName: file.name,
      mimeType: file.type || "application/octet-stream",
      totalSizeBytes: file.size,
      clientModifiedAt: new Date(file.lastModified).toISOString(),
    },
    signal,
    startKey,
  );
  startKeys.delete(file);
  const sessionPath = `${base}/${encodeURIComponent(session.id)}`;
  let expectedChecksum: string | null = null;
  try {
    expectedChecksum = await sendChunks(
      sessionPath,
      session.chunkSizeBytes ?? Math.max(file.size, 1),
      send,
    );
    await postJson(`${sessionPath}/complete`, { expectedChecksum }, signal);
  } catch (error) {
    if (expectedChecksum && !signal.aborted && outcomeUnknown(error)) {
      unanswered.set(file, { sessionPath, expectedChecksum });
    } else {
      // Stopped or failed: free the staged bytes now instead of at expiry.
      void fetch(appPath(sessionPath), { method: "DELETE" }).catch(
        () => undefined,
      );
    }
    throw error;
  }
};
