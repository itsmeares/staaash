import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { hc, type ClientResponse } from "hono/client";

import { ApiError, read } from "@/lib/api";
import type { FolderOperationResponse } from "@/server/files/types";
import type { AppType } from "@/server/http/app";

import { version } from "../../package.json";

export { ApiError };

/** The device token stopped working: signed out from the web app, or revoked. */
export class SignedOutError extends Error {}

/** The server needs a newer app; it says so with 426. */
export class AppTooOldError extends Error {}

/** What every request signed in as this device sends. */
export const deviceHeaders = (token: string) => ({
  authorization: `Bearer ${token}`,
  // The server turns away apps older than it supports, even mid-run.
  "x-staaash-client": version,
});

const refusal = (response: Response) => {
  if (response.status === 401) return new SignedOutError("Signed out.");
  if (response.status === 426) return new AppTooOldError("App too old.");
  return null;
};

const RETRIES = 5;
const SLOW_CHUNK_MS = 8000;
const FOLLOW_OPERATION_MS = 1000;

type Note = (stage: string, detail: unknown) => void;

const retryDelay = (response: Response | null, attempt: number) => {
  const header = Number(response?.headers.get("retry-after"));
  const seconds = Number.isFinite(header) && header > 0 ? header : 2 ** attempt;
  return Math.min(seconds, 60) * 1000;
};

/**
 * Retries a busy server (503 with Retry-After) and dropped connections. Every
 * storage write carries an Idempotency-Key, so a retry replays the first
 * attempt instead of repeating it.
 */
// Retry rules for busy, dropped and signed-out replies.
// fallow-ignore-next-line complexity
const retryingFetch = async (
  input: RequestInfo | URL,
  init?: RequestInit,
  makeBody?: () => ReadableStream<Uint8Array>,
  note?: Note,
): Promise<Response> => {
  for (let attempt = 0; ; attempt += 1) {
    let response: Response | null = null;
    let failed: unknown;
    try {
      response = await fetch(
        input,
        makeBody
          ? ({ ...init, body: makeBody(), duplex: "half" } as RequestInit)
          : init,
      );
    } catch (error) {
      if (attempt >= RETRIES || init?.signal?.aborted) throw error;
      failed = error;
    }
    if (response && response.status !== 503) {
      const refused = refusal(response);
      if (refused) throw refused;
      return response;
    }
    if (response && attempt >= RETRIES) return response;
    // A retry waits without sending; the log is the only place it shows.
    note?.(
      "retrying a request",
      response ? `the server answered ${response.status}` : failed,
    );
    await sleep(retryDelay(response, attempt), undefined, {
      signal: init?.signal ?? undefined,
    });
  }
};

/** Sends `parts` in slices and reports each one as it goes out. */
const streamOf = (
  parts: Buffer[],
  onBytes: (bytes: number, offset: number) => void,
) => {
  let part = 0;
  let inPart = 0;
  let offset = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      while (part < parts.length && inPart === parts[part].length) {
        part += 1;
        inPart = 0;
      }
      if (part === parts.length) return controller.close();
      const end = Math.min(inPart + 64 * 1024, parts[part].length);
      controller.enqueue(parts[part].subarray(inPart, end));
      offset += end - inPart;
      onBytes(end - inPart, offset);
      inPart = end;
    },
  });
};

export type Api = ReturnType<typeof createApi>;

/** A file as rename, move and trash answer with it. */
type FileMutation = {
  file: {
    id: string;
    folderId: string | null;
    name: string;
    sizeBytes: number;
    storageRevision?: number;
    clientModifiedAt?: string | null;
  };
};

/** One file of a small-file upload. */
export type SmallFile = {
  name: string;
  checksum: string;
  modifiedAt: number;
  replace: { id: string; rev: number } | null;
  body: Buffer;
  /** Bytes of this file sent, and how far into it. */
  onBytes: (bytes: number, offset: number) => void;
};

/**
 * Every call the sync engine makes, signed in with the device token.
 * `signal` ends every request and retry wait, so a stop never waits on them.
 */
export const createApi = (
  serverUrl: string,
  token: string,
  signal?: AbortSignal,
  note?: Note,
) => {
  const headers = deviceHeaders(token);
  const send = (
    input: RequestInfo | URL,
    init?: RequestInit,
    makeBody?: () => ReadableStream<Uint8Array>,
  ) =>
    retryingFetch(
      input,
      { ...init, signal: init?.signal ?? signal },
      makeBody,
      note,
    );
  const client = hc<AppType>(serverUrl, { headers, fetch: send });
  const write = () => ({
    headers: { ...headers, "idempotency-key": randomUUID() },
  });
  const revision = (ifRevision: number | null) =>
    ifRevision === null ? {} : { ifRevision: String(ifRevision) };
  const raw = (
    path: string,
    init: RequestInit = {},
    makeBody?: () => ReadableStream<Uint8Array>,
  ) => {
    const merged = new Headers(init.headers);
    for (const [name, value] of Object.entries(headers))
      merged.set(name, value);
    return send(
      new URL(path, serverUrl),
      {
        ...init,
        headers: merged,
      },
      makeBody,
    );
  };

  const fileMutation = async (
    path: string,
    ifRevision: number,
    body: Record<string, unknown> | null,
  ) => {
    const url = `${path}?ifRevision=${ifRevision}`;
    const response = await raw(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "idempotency-key": randomUUID(),
      },
      body: JSON.stringify(body ?? {}),
    });
    return read(
      Promise.resolve(
        response as unknown as ClientResponse<FileMutation, 200, "json">,
      ),
    );
  };

  // A large folder changes in the background and answers with an operation
  // to follow. Inside one request the change held it open for as long as it
  // ran, and proxies cut such requests off while the server carried on.
  const inBackground = () => ({
    headers: { ...write().headers, prefer: "respond-async" },
  });
  const finishedFolder = async <T extends object>(pending: Promise<T>) => {
    let answer: object = await pending;
    while (!("folder" in answer)) {
      const operation = answer as FolderOperationResponse;
      if (operation.status === "succeeded" && operation.response) {
        answer = operation.response;
        break;
      }
      if (
        operation.status === "failed" ||
        operation.status === "recovery_required"
      ) {
        throw new ApiError(
          operation.error?.status ?? 503,
          operation.error?.message ?? "The folder change did not finish.",
          operation.error?.code,
        );
      }
      await sleep(FOLLOW_OPERATION_MS, undefined, { signal });
      answer = await read(
        client.api.files.folders.operations[":operationId"].$get({
          param: { operationId: operation.operationId },
        }),
      );
    }
    return answer as Extract<T, { folder: unknown }>;
  };

  return {
    session: () => read(client.api.auth.session.$get()),
    folders: () => read(client.api.files.folders.tree.$get()),
    snapshot: (folderId: string | null, cursor: string | null) =>
      read(
        client.api.sync.snapshot.$get({
          query: {
            ...(folderId ? { folderId } : {}),
            ...(cursor ? { cursor } : {}),
            limit: "5000",
          },
        }),
      ),
    changes: (after: string) =>
      read(client.api.sync.changes.$get({ query: { after, limit: "1000" } })),
    lockedIds: (ids: string[]) =>
      read(client.api.sync.locked.$post({ json: { ids } })),
    createFolder: (parentId: string, name: string) =>
      read(
        client.api.files.folders.$post({ json: { parentId, name } }, write()),
      ),
    // The typed client merges these paths with a pattern route, so they go
    // through plain requests with the server's documented FileMutation shape.
    moveFile: (
      fileId: string,
      ifRevision: number,
      destinationFolderId: string,
    ) =>
      fileMutation(`/api/files/files/${fileId}/move`, ifRevision, {
        destinationFolderId,
      }),
    renameFile: (fileId: string, ifRevision: number, name: string) =>
      fileMutation(`/api/files/files/${fileId}/rename`, ifRevision, { name }),
    trashFile: (fileId: string, ifRevision: number) =>
      fileMutation(`/api/files/files/${fileId}/trash`, ifRevision, null),
    moveFolder: (
      folderId: string,
      ifRevision: number,
      destinationFolderId: string,
    ) =>
      finishedFolder(
        read(
          client.api.files.folders[":folderId"].move.$post(
            {
              param: { folderId },
              query: revision(ifRevision),
              json: { destinationFolderId },
            },
            inBackground(),
          ),
        ),
      ),
    renameFolder: (folderId: string, ifRevision: number, name: string) =>
      finishedFolder(
        read(
          client.api.files.folders[":folderId"].rename.$post(
            {
              param: { folderId },
              query: revision(ifRevision),
              json: { name },
            },
            inBackground(),
          ),
        ),
      ),
    trashFolder: (folderId: string, ifRevision: number) =>
      finishedFolder(
        read(
          client.api.files.folders[":folderId"].trash.$post(
            { param: { folderId }, query: revision(ifRevision) },
            inBackground(),
          ),
        ),
      ),
    keepMine: (fileId: string, ifRevision: number, conflictCopyId: string) =>
      read(
        client.api.sync.conflicts["keep-mine"].$post(
          { json: { fileId, ifRevision, conflictCopyId } },
          write(),
        ),
      ),
    startUpload: (input: {
      folderId: string;
      name: string;
      size: number;
      modifiedAt: number;
      replace: boolean;
      chunkSizeBytes?: number;
    }) =>
      read(
        client.api.uploads.sessions.$post(
          {
            json: {
              folderId: input.folderId,
              originalName: input.name,
              mimeType: "application/octet-stream",
              totalSizeBytes: input.size,
              conflictStrategy: input.replace ? "replace" : "fail",
              clientModifiedAt: new Date(input.modifiedAt).toISOString(),
              chunkSizeBytes: input.chunkSizeBytes,
            },
          },
          write(),
        ),
      ),
    uploadStatus: (id: string, signal?: AbortSignal) =>
      read(
        client.api.uploads.sessions[":id"].$get(
          { param: { id } },
          { init: { signal } },
        ),
      ),
    cancelUpload: (id: string) =>
      read(client.api.uploads.sessions[":id"].$delete({ param: { id } })),
    // Only reads and chunk sends take a stop signal. A request that commits
    // runs to its answer, so a pause never leaves the client unsure whether
    // the server kept it.
    /** `end` is inclusive, as in Content-Range. */
    uploadChunk: async (
      id: string,
      start: number,
      body: Buffer,
      total: number,
      onBytes: (bytes: number, offset: number) => void,
      stop?: AbortSignal,
    ) => {
      const started = Date.now();
      const response = await raw(
        `/api/uploads/sessions/${id}`,
        {
          method: "PATCH",
          signal: stop,
          headers: {
            "content-type": "application/octet-stream",
            "content-length": String(body.length),
            "content-range": `bytes ${start}-${start + body.length - 1}/${total}`,
          },
        },
        () => streamOf([body], onBytes),
      );
      const took = Date.now() - started;
      if (took > SLOW_CHUNK_MS) {
        note?.(
          "slow upload chunk",
          `${Math.round(took / 1000)} s for ${body.length} bytes`,
        );
      }
      if (!response.ok) await read(Promise.resolve(response as never));
    },
    /**
     * Files up to one chunk each, into one folder, in one multipart request
     * with no session. Answers each file in order, or the refusal for a name
     * that is taken; any other refusal is the whole request's.
     */
    uploadSmall: async (folderId: string, files: SmallFile[]) => {
      const manifest = JSON.stringify(
        files.map((file, index) => ({
          clientKey: String(index),
          originalName: file.name,
          expectedChecksum: file.checksum,
          conflictStrategy: file.replace ? "replace" : "fail",
          clientModifiedAt: new Date(file.modifiedAt).toISOString(),
          ...(file.replace && {
            ifRevision: file.replace.rev,
            ifFileId: file.replace.id,
          }),
        })),
      );
      // Framed by hand around each file's own buffer, so the files are not
      // copied again.
      const boundary = `staaash-${randomUUID()}`;
      const field = (name: string, value: string) =>
        `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`;
      const parts: Buffer[] = [
        Buffer.from(field("folderId", folderId) + field("manifest", manifest)),
      ];
      // Where each file's bytes start in the body.
      const starts: number[] = [];
      let length = parts[0]!.length;
      for (const file of files) {
        // Escaped as browsers do; the parser turns it back into the name.
        const filename = file.name.replace(/["\r\n]/g, encodeURIComponent);
        const head = Buffer.from(
          `--${boundary}\r\nContent-Disposition: form-data; name="files"; filename="${filename}"\r\nContent-Type: application/octet-stream\r\n\r\n`,
        );
        parts.push(head, file.body, Buffer.from("\r\n"));
        starts.push(length + head.length);
        length += head.length + file.body.length + 2;
      }
      parts.push(Buffer.from(`--${boundary}--\r\n`));
      const onBytes = (bytes: number, offset: number) =>
        files.forEach((file, index) => {
          const within = (at: number) =>
            Math.min(Math.max(at - starts[index]!, 0), file.body.length);
          const from = within(offset - bytes);
          const to = within(offset);
          if (to > from) file.onBytes(to - from, to);
        });
      const response = await raw(
        "/api/files/files",
        {
          method: "POST",
          headers: {
            "content-type": `multipart/form-data; boundary=${boundary}`,
            "content-length": String(
              parts.reduce((total, part) => total + part.length, 0),
            ),
            "idempotency-key": randomUUID(),
          },
        },
        () => streamOf(parts, onBytes),
      );
      type Answer = {
        uploadedFiles: FileMutation["file"][];
        conflicts?: { clientKey: string }[];
      };
      let answer: Answer;
      let taken: ApiError | null = null;
      try {
        answer = (await read(Promise.resolve(response as never))) as Answer;
      } catch (error) {
        // A taken name comes back with the files that did go up.
        if (
          !(error instanceof ApiError) ||
          error.code !== "FILE_NAME_CONFLICT" ||
          !Array.isArray(error.body?.uploadedFiles)
        )
          throw error;
        answer = error.body as Answer;
        taken = error;
      }
      const conflicted = new Set(
        (answer.conflicts ?? []).map((each) => each.clientKey),
      );
      // The server answers the files it saved in the order they were sent.
      const saved = answer.uploadedFiles.values();
      return files.map((_file, index) =>
        taken && conflicted.has(String(index))
          ? taken
          : (saved.next().value as FileMutation["file"]),
      );
    },
    completeUpload: (
      id: string,
      checksum: string,
      replace: { id: string; rev: number } | null,
    ) =>
      read(
        client.api.uploads.sessions[":id"].complete.$post(
          {
            param: { id },
            json: {
              expectedChecksum: checksum,
              ...(replace && { ifRevision: replace.rev, ifFileId: replace.id }),
            },
          },
          write(),
        ),
      ),
    /** The file an open ticket from the web drive names. */
    openFile: (ticket: string) =>
      read(client.api.desktop.open.$post({ json: { ticket } })),
    download: async (fileId: string, signal?: AbortSignal) => {
      const response = await raw(`/api/files/files/${fileId}/download`, {
        signal,
      });
      if (!response.ok || !response.body) {
        await read(Promise.resolve(response as never));
        throw new ApiError(response.status, "Download failed.");
      }
      return response.body;
    },
    /** The server's push channel; resolves when the stream ends. */
    events: async (onChange: () => void, signal: AbortSignal) => {
      const response = await fetch(new URL("/api/sync/events", serverUrl), {
        headers: { ...headers, accept: "text/event-stream" },
        signal,
      });
      const refused = refusal(response);
      if (refused) throw refused;
      if (!response.ok || !response.body) {
        throw new ApiError(response.status, "Live updates are unavailable.");
      }
      const decoder = new TextDecoder();
      let buffer = "";
      for await (const chunk of response.body) {
        buffer += decoder.decode(chunk, { stream: true });
        let end;
        while ((end = buffer.indexOf("\n\n")) !== -1) {
          const message = buffer.slice(0, end);
          buffer = buffer.slice(end + 2);
          if (/^data:/m.test(message)) onChange();
        }
      }
    },
  };
};

/** Server facts that need no sign-in: the version check before anything else. */
export const fetchVersion = async (serverUrl: string, stop?: AbortSignal) => {
  const timeout = AbortSignal.timeout(15_000);
  const response = await fetch(new URL("/api/version", serverUrl), {
    signal: stop ? AbortSignal.any([timeout, stop]) : timeout,
  });
  if (!response.ok) {
    throw new ApiError(response.status, "This is not a Staaash server.");
  }
  return (await response.json()) as {
    version: string;
    minClientVersion: string;
    /** Missing on servers from before 2.2, which refuse these names everywhere. */
    windowsNamesOnly?: boolean;
  };
};
