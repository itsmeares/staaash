import { appPath } from "@/lib/app-path";
import { createFileSha256Hasher } from "@/lib/transfers/file-checksum";
import {
  queuedFetch,
  queuedXhrUpload,
  readResponseError,
} from "@/lib/transfers/request-queue";

// A visitor's browser sends each file in pieces to the link's own upload
// routes, then sends the file's SHA-256 so the server can check every byte.

const uploadsPath = (token: string) =>
  `/s/${encodeURIComponent(token)}/uploads`;

const postJson = async <T>(
  path: string,
  body: unknown,
  signal?: AbortSignal,
): Promise<T> => {
  const response = await queuedFetch(
    "upload",
    appPath(path),
    {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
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
    throw new Error(
      await readResponseError(response, "Something went wrong. Try again."),
    );
  }
  return (await response.json()) as T;
};

/** Where the files go: the sender's folder, and any folders being sent. */
export const prepareLinkUpload = (
  token: string,
  senderName: string,
  paths: string[],
) =>
  postJson<{
    folderId: string;
    folders: Array<{ path: string; folderId: string }>;
  }>(`${uploadsPath(token)}/prepare`, { senderName, paths });

export const sendLinkFile = async ({
  token,
  folderId,
  file,
  signal,
  onProgress,
}: {
  token: string;
  folderId: string;
  file: File;
  signal: AbortSignal;
  onProgress: (sentBytes: number) => void;
}) => {
  const base = uploadsPath(token);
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
  );
  const sessionPath = `${base}/${encodeURIComponent(session.id)}`;
  try {
    const chunkSize = session.chunkSizeBytes ?? Math.max(file.size, 1);
    const hasher = await createFileSha256Hasher();
    for (let start = 0; start < file.size; start += chunkSize) {
      const end = Math.min(start + chunkSize, file.size);
      const buffer = await file.slice(start, end).arrayBuffer();
      hasher.update(new Uint8Array(buffer));
      const result = await queuedXhrUpload({
        url: appPath(sessionPath),
        method: "PATCH",
        headers: {
          "Content-Type": "application/octet-stream",
          "Content-Range": `bytes ${start}-${end - 1}/${file.size}`,
        },
        body: buffer,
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
    await postJson(
      `${sessionPath}/complete`,
      { expectedChecksum: hasher.digest("hex") },
      signal,
    );
  } catch (error) {
    // Stopped or failed: free the staged bytes now instead of at expiry.
    void fetch(appPath(sessionPath), { method: "DELETE" }).catch(
      () => undefined,
    );
    throw error;
  }
};
