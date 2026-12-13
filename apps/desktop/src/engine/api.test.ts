import { createServer } from "node:http";
import { once } from "node:events";
import { expect, it } from "vite-plus/test";

import { version } from "../../package.json";
import { ApiError, AppTooOldError, createApi } from "./api";

it("keeps the server's upload limit message and exact byte details", async () => {
  const refusal = {
    code: "UPLOAD_SIZE_LIMIT_EXCEEDED",
    error: "This file exceeds the server's 10.0 GB upload limit.",
    details: { maxUploadBytes: "10737418240" },
  };
  const server = createServer((_request, response) => {
    response.writeHead(413, { "content-type": "application/json" });
    response.end(JSON.stringify(refusal));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("No port");
    const api = createApi(`http://127.0.0.1:${address.port}`, "fake-token");
    await expect(
      api.startUpload({
        folderId: "folder",
        name: "large.bin",
        size: 15_032_385_536,
        modifiedAt: 0,
        replace: false,
      }),
    ).rejects.toMatchObject({
      constructor: ApiError,
      status: 413,
      code: refusal.code,
      message: refusal.error,
      body: refusal,
    });
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  }
});

it("replays the complete upload body after a retry, reports bytes sent and notes the retry", async () => {
  const received: Buffer[] = [];
  const server = createServer(async (request, response) => {
    const parts: Buffer[] = [];
    for await (const part of request) parts.push(part as Buffer);
    received.push(Buffer.concat(parts));
    if (received.length === 1) {
      response.writeHead(503, { "retry-after": "0.01" });
    } else {
      response.writeHead(204);
    }
    response.end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("No port");
    const notes: unknown[][] = [];
    const api = createApi(
      `http://127.0.0.1:${address.port}`,
      "fake-token",
      undefined,
      (...note) => notes.push(note),
    );
    const body = Buffer.alloc(200_000, 42);
    let sent = 0;
    await api.uploadChunk("fake", 0, body, body.length, (bytes) => {
      sent += bytes;
    });
    expect(received).toEqual([body, body]);
    expect(sent).toBe(body.length * 2);
    expect(notes).toEqual([["retrying a request", "the server answered 503"]]);
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  }
});

it("stops a chunk's retry wait when sync pauses", async () => {
  let requests = 0;
  const server = createServer(async (request, response) => {
    for await (const _ of request);
    requests += 1;
    response.writeHead(503, { "retry-after": "60" });
    response.end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("No port");
    let retrying!: () => void;
    const waiting = new Promise<void>((resolve) => (retrying = resolve));
    const api = createApi(
      `http://127.0.0.1:${address.port}`,
      "fake-token",
      undefined,
      () => retrying(),
    );
    const pause = new AbortController();
    const body = Buffer.alloc(16, 1);
    const sending = api.uploadChunk(
      "fake",
      0,
      body,
      body.length,
      () => {},
      pause.signal,
    );
    // The retry note comes just before the wait, so the pause lands in it.
    await waiting;
    pause.abort();
    await expect(sending).rejects.toThrow();
    expect(requests).toBe(1);
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  }
});

it("sends small files as one multipart body and answers each one", async () => {
  let form: FormData | null = null;
  let length = "";
  const server = createServer(async (request, response) => {
    const parts: Buffer[] = [];
    for await (const part of request) parts.push(part as Buffer);
    length = request.headers["content-length"] ?? "";
    form = await new Response(Buffer.concat(parts), {
      headers: { "content-type": request.headers["content-type"] ?? "" },
    }).formData();
    // The first name is taken; the second file is saved.
    response.writeHead(409, { "content-type": "application/json" });
    response.end(
      JSON.stringify({
        error: "Taken.",
        code: "FILE_NAME_CONFLICT",
        uploadedFiles: [{ id: "remote" }],
        conflicts: [{ clientKey: "0" }],
      }),
    );
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("No port");
    const api = createApi(`http://127.0.0.1:${address.port}`, "fake-token");
    const bodies = [Buffer.alloc(150_000, 7), Buffer.alloc(90_000, 8)];
    const names = ['a "quoted"\nnote.heic', "plain.txt"];
    const sent = [0, 0];
    const answers = await api.uploadSmall(
      "folder",
      bodies.map((body, index) => ({
        name: names[index]!,
        checksum: `hash-${index}`,
        modifiedAt: 0,
        replace: index === 0 ? null : { id: "file-1", rev: 4 },
        body,
        onBytes: (bytes: number, offset: number) => {
          sent[index] += bytes;
          expect(offset).toBe(sent[index]);
        },
      })),
    );
    expect(answers[0]).toMatchObject({
      status: 409,
      code: "FILE_NAME_CONFLICT",
    });
    expect(answers[1]).toEqual({ id: "remote" });
    expect(sent).toEqual(bodies.map((body) => body.length));
    const parsed = form as unknown as FormData;
    expect(parsed.get("folderId")).toBe("folder");
    expect(JSON.parse(parsed.get("manifest") as string)).toEqual([
      {
        clientKey: "0",
        originalName: names[0],
        expectedChecksum: "hash-0",
        conflictStrategy: "fail",
        clientModifiedAt: new Date(0).toISOString(),
      },
      {
        clientKey: "1",
        originalName: names[1],
        expectedChecksum: "hash-1",
        conflictStrategy: "replace",
        clientModifiedAt: new Date(0).toISOString(),
        ifRevision: 4,
        ifFileId: "file-1",
      },
    ]);
    const files = parsed.getAll("files") as File[];
    expect(files.map((file) => file.name)).toEqual(names);
    for (const [index, file] of files.entries()) {
      expect(Buffer.from(await file.arrayBuffer())).toEqual(bodies[index]);
    }
    expect(Number(length)).toBeGreaterThan(150_000 + 90_000);
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  }
});

it("follows a large folder change the server runs in the background", async () => {
  const seen: { method?: string; url?: string; prefer?: string }[] = [];
  let polls = 0;
  const folder = { id: "folder", name: "Renamed", storageRevision: 2 };
  const server = createServer(async (request, response) => {
    for await (const _ of request);
    seen.push({
      method: request.method,
      url: request.url,
      prefer: String(request.headers.prefer),
    });
    response.setHeader("content-type", "application/json");
    if (request.method === "POST") {
      response.writeHead(202);
      response.end(JSON.stringify({ operationId: "op", status: "queued" }));
      return;
    }
    polls += 1;
    response.end(
      JSON.stringify(
        polls === 1
          ? { operationId: "op", status: "running" }
          : { operationId: "op", status: "succeeded", response: { folder } },
      ),
    );
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("No port");
    const api = createApi(`http://127.0.0.1:${address.port}`, "fake-token");
    await expect(api.renameFolder("folder", 1, "Renamed")).resolves.toEqual({
      folder,
    });
    expect(seen[0]).toMatchObject({ method: "POST", prefer: "respond-async" });
    expect(seen.slice(1).map((each) => each.url)).toEqual([
      "/api/files/folders/operations/op",
      "/api/files/folders/operations/op",
    ]);
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  }
});

it("reports a background folder change that failed as the server's error", async () => {
  const server = createServer(async (request, response) => {
    for await (const _ of request);
    response.setHeader("content-type", "application/json");
    response.writeHead(request.method === "POST" ? 202 : 200);
    response.end(
      JSON.stringify(
        request.method === "POST"
          ? { operationId: "op", status: "queued" }
          : {
              operationId: "op",
              status: "failed",
              error: {
                status: 409,
                code: "REVISION_MISMATCH",
                message: "The folder changed meanwhile.",
              },
            },
      ),
    );
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("No port");
    const api = createApi(`http://127.0.0.1:${address.port}`, "fake-token");
    await expect(api.trashFolder("folder", 1)).rejects.toMatchObject({
      constructor: ApiError,
      status: 409,
      code: "REVISION_MISMATCH",
      message: "The folder changed meanwhile.",
    });
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  }
});

it("tells the server its version and stops when the server needs a newer app", async () => {
  const seen: (string | undefined)[] = [];
  const server = createServer((request, response) => {
    seen.push(request.headers["x-staaash-client"] as string | undefined);
    response.writeHead(426, { "content-type": "application/json" });
    response.end(JSON.stringify({ code: "APP_TOO_OLD", error: "Too old." }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("No port");
    const api = createApi(`http://127.0.0.1:${address.port}`, "fake-token");
    await expect(api.changes("0")).rejects.toBeInstanceOf(AppTooOldError);
    expect(seen).toEqual([version]);
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  }
});
