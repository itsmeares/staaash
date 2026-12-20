import { readdir, stat } from "node:fs/promises";
import path from "node:path";

import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { StorageTransactionUnavailableError } from "@staaash/db/storage-transactions";

const getRequestSession = vi.fn();
const uploadFiles = vi.fn();
const pairUploadRequestItems = vi.fn();
const parseUploadManifest = vi.fn();
const readStorageIdempotencyKey = vi.fn();

vi.mock("@/server/auth/guards", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/auth/guards")>()),
  getRequestSession,
}));

vi.mock("@/server/files/service", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/files/service")>()),
  filesService: {
    uploadFiles,
  },
}));

vi.mock("@/server/retrieval/recent-tracking", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("@/server/retrieval/recent-tracking")
  >()),
  recordFileAccessBestEffort: vi.fn(),
}));

vi.mock("@/server/uploads", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/uploads")>()),
  pairUploadRequestItems,
  parseUploadManifest,
}));

vi.mock("@/server/storage-idempotency", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/storage-idempotency")>()),
  attachStorageMutationHeader: (response: Response) => response,
  readStorageIdempotencyKey,
}));

const multipartRequest = (
  accept: string,
  url = "http://localhost:3000/api/files/files",
) => {
  const body = new FormData();
  body.append("redirectTo", "/home");
  body.append(
    "manifest",
    JSON.stringify([{ clientKey: "client-1", originalName: "notes.txt" }]),
  );
  body.append(
    "files",
    new File(["hello"], "notes.txt", { type: "text/plain" }),
  );

  return new Request(url, {
    method: "POST",
    headers: {
      accept,
      host: "localhost:3000",
      origin: "http://localhost:3000",
    },
    body,
  });
};

const malformedMultipartRequest = () =>
  new Request("http://localhost:3000/api/files/files", {
    method: "POST",
    headers: {
      accept: "application/json",
      host: "localhost:3000",
      origin: "http://localhost:3000",
      "content-type": "multipart/form-data; boundary=missing-end",
    },
    body: "--missing-end\r\n",
  });

describe("direct upload route", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("rejects unauthenticated multipart requests before reading the body", async () => {
    getRequestSession.mockResolvedValueOnce(null);
    const request = multipartRequest("application/json");
    const { app } = await import("@/server/http/app");

    const response = await app.request(request);

    expect(response.status).toBe(401);
    expect(request.bodyUsed).toBe(false);
    expect(uploadFiles).not.toHaveBeenCalled();
  });

  it("answers signed-out uploads with 401 without reading the body", async () => {
    getRequestSession.mockResolvedValueOnce(null);
    const request = multipartRequest("text/html");
    const { app } = await import("@/server/http/app");

    const response = await app.request(request);

    expect(response.status).toBe(401);
    expect(request.bodyUsed).toBe(false);
  });

  it("rejects cross-origin multipart requests before auth or body parsing", async () => {
    const request = multipartRequest("application/json");
    request.headers.set("origin", "https://evil.example");
    const { app } = await import("@/server/http/app");

    const response = await app.request(request);

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toMatchObject({
      error: "Cross-origin requests are not allowed.",
    });
    expect(getRequestSession).not.toHaveBeenCalled();
    expect(request.bodyUsed).toBe(false);
  });

  it("parses and delegates authenticated multipart uploads", async () => {
    getRequestSession.mockResolvedValueOnce({
      user: { id: "user-1", role: "member" },
    });
    readStorageIdempotencyKey.mockReturnValueOnce("mutation-1");
    parseUploadManifest.mockReturnValueOnce([
      { clientKey: "client-1", originalName: "notes.txt" },
    ]);
    pairUploadRequestItems.mockReturnValueOnce(["upload-item"]);
    uploadFiles.mockResolvedValueOnce({ uploadedFiles: [], conflicts: [] });
    const request = multipartRequest("application/json");
    const { app } = await import("@/server/http/app");

    const response = await app.request(request);

    expect(response.status).toBe(201);
    expect(request.bodyUsed).toBe(true);
    expect(pairUploadRequestItems).toHaveBeenCalledWith(expect.anything(), [
      expect.objectContaining({ name: "notes.txt", size: 5 }),
    ]);
    expect(uploadFiles).toHaveBeenCalledWith({
      actorUserId: "user-1",
      actorRole: "member",
      lockedOpen: false,
      folderId: null,
      items: ["upload-item"],
      idempotencyKey: "mutation-1",
      // The byte limit re-wraps a body without a length; its signal follows.
      signal: expect.any(AbortSignal),
    });
  });

  it("rejects oversized authenticated requests before parsing the body", async () => {
    getRequestSession.mockResolvedValueOnce({
      user: { id: "user-1", role: "member" },
    });
    const request = multipartRequest("application/json");
    request.headers.set("content-length", String(Number.MAX_SAFE_INTEGER));
    const { app } = await import("@/server/http/app");

    const response = await app.request(request);

    expect(response.status).toBe(413);
    expect(request.bodyUsed).toBe(false);
    expect(uploadFiles).not.toHaveBeenCalled();
  });

  it("returns a classified unavailable response for an invalidated storage transaction", async () => {
    getRequestSession.mockResolvedValueOnce({
      user: { id: "user-1", role: "member" },
    });
    const error = new StorageTransactionUnavailableError(
      new Error(
        "Client has encountered a connection error and is not queryable",
      ),
    );
    uploadFiles.mockRejectedValueOnce(error);
    const { app } = await import("@/server/http/app");
    const response = await app.request(multipartRequest("application/json"));
    expect(response.status).toBe(503);
    expect(response.headers.has("Retry-After")).toBe(false);
    await expect(response.json()).resolves.toMatchObject({
      error: error.message,
      code: "STORAGE_TRANSACTION_UNAVAILABLE",
    });
    expect(uploadFiles).toHaveBeenCalledOnce();
  });

  it("returns a clear error for an incomplete multipart body", async () => {
    getRequestSession.mockResolvedValueOnce({
      user: { id: "user-1", role: "member" },
    });
    const request = malformedMultipartRequest();
    const { app } = await import("@/server/http/app");

    const response = await app.request(request);

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({
      error: "The upload request was incomplete or invalid.",
      code: "INVALID_MULTIPART_BODY",
    });
    expect(uploadFiles).not.toHaveBeenCalled();
  });

  it("refuses a chunked request once it passes the size limit", async () => {
    getRequestSession.mockResolvedValueOnce({
      user: { id: "user-1", role: "member" },
    });
    const { DIRECT_UPLOAD_MAX_REQUEST_BYTES } =
      await import("@/lib/upload-limits");
    const chunk = new Uint8Array(1024 * 1024);
    let sent = 0;
    const { app } = await import("@/server/http/app");

    const response = await app.request(
      new Request("http://localhost:3000/api/files/files", {
        method: "POST",
        headers: {
          accept: "application/json",
          host: "localhost:3000",
          origin: "http://localhost:3000",
          "content-type": "multipart/form-data; boundary=never-sent",
          "transfer-encoding": "chunked",
        },
        body: new ReadableStream({
          pull(controller) {
            sent += chunk.length;
            controller.enqueue(chunk);
          },
        }),
        duplex: "half",
      } as RequestInit),
    );

    expect(response.status).toBe(413);
    await expect(response.json()).resolves.toMatchObject({
      code: "UPLOAD_REQUEST_TOO_LARGE",
    });
    expect(sent).toBeLessThan(
      DIRECT_UPLOAD_MAX_REQUEST_BYTES + 8 * chunk.length,
    );
    expect(uploadFiles).not.toHaveBeenCalled();
  });

  it("writes a chunked request to staging while it is still arriving", async () => {
    getRequestSession.mockResolvedValueOnce({
      user: { id: "user-1", role: "member" },
    });
    uploadFiles.mockRejectedValueOnce(new Error("not needed"));
    const { getStorageRoot } = await import("@/server/storage");
    const tmp = path.join(getStorageRoot(), "tmp");
    const before = new Set(await readdir(tmp).catch(() => []));
    const onDisk = async () => {
      for (const name of await readdir(tmp).catch(() => [])) {
        if (before.has(name) || !name.endsWith(".upload")) continue;
        if ((await stat(path.join(tmp, name))).size > 0) return true;
      }
      return false;
    };
    const encoder = new TextEncoder();
    const parts = [
      '--b\r\nContent-Disposition: form-data; name="files"; filename="a.bin"\r\n\r\n',
      "x".repeat(64 * 1024),
    ];
    let seenWhileArriving = false;
    const { app } = await import("@/server/http/app");

    await app.request(
      new Request("http://localhost:3000/api/files/files", {
        method: "POST",
        headers: {
          accept: "application/json",
          host: "localhost:3000",
          origin: "http://localhost:3000",
          "content-type": "multipart/form-data; boundary=b",
          "transfer-encoding": "chunked",
        },
        body: new ReadableStream({
          async pull(controller) {
            const next = parts.shift();
            if (next) return controller.enqueue(encoder.encode(next));
            for (let tries = 0; tries < 100 && !seenWhileArriving; tries++) {
              seenWhileArriving = await onDisk();
              await new Promise((resolve) => setTimeout(resolve, 10));
            }
            controller.enqueue(encoder.encode("\r\n--b--\r\n"));
            controller.close();
          },
        }),
        duplex: "half",
      } as RequestInit),
    );

    expect(seenWhileArriving).toBe(true);
  });

  it("removes the files it wrote when the upload fails", async () => {
    getRequestSession.mockResolvedValueOnce({
      user: { id: "user-1", role: "member" },
    });
    uploadFiles.mockRejectedValueOnce(new Error("save failed"));
    const { getStorageRoot } = await import("@/server/storage");
    const staging = () =>
      readdir(path.join(getStorageRoot(), "tmp")).catch(() => []);
    const before = new Set(await staging());
    const { app } = await import("@/server/http/app");

    const response = await app.request(multipartRequest("application/json"));

    expect(response.status).toBe(500);
    expect(pairUploadRequestItems).toHaveBeenCalledOnce();
    expect((await staging()).filter((entry) => !before.has(entry))).toEqual([]);
  });
});
