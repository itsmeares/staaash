import { Readable } from "node:stream";

import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

const {
  openMock,
  getStoragePathMock,
  markFileStorageMissingMock,
  findFileByIdMock,
} = vi.hoisted(() => ({
  openMock: vi.fn(),
  getStoragePathMock: vi.fn(),
  markFileStorageMissingMock: vi.fn(),
  findFileByIdMock: vi.fn(async () => ({})),
}));

vi.mock("@/server/storage-read-guard", () => ({
  assertStorageEntityReadable: vi.fn(async () => undefined),
}));

vi.mock("node:fs/promises", () => ({
  open: openMock,
}));

vi.mock("@/server/storage", () => ({
  getStoragePath: getStoragePathMock,
  getStorageRoot: () => "/files",
}));

vi.mock("@/server/files/repository", () => ({
  filesRepository: {
    markFileStorageMissing: markFileStorageMissingMock,
    findFileById: findFileByIdMock,
  },
}));

import {
  createInlineOriginalContentResponse,
  MediaContentError,
} from "./content-response";
import { createPublicShareContentResponse } from "./public-share-content-response";

type StoredFile = Parameters<
  typeof createInlineOriginalContentResponse
>[0]["file"];

const makeFile = (overrides: Partial<StoredFile> = {}): StoredFile => {
  const at = new Date("2026-04-06T12:00:00.000Z");
  return {
    id: "file-1",
    ownerUserId: "member-1",
    ownerStorageId: "member-1",
    folderId: null,
    name: "clip.mp4",
    mimeType: "video/mp4",
    sizeBytes: 100,
    viewerKind: "video",
    deletedAt: null,
    createdAt: at,
    updatedAt: at,
    modifiedAt: at,
    storageKey: "files/member-1/clip.mp4",
    storageStatus: "available",
    storageCheckedAt: null,
    storageMissingAt: null,
    contentChecksum: null,
    locked: false,
    ...overrides,
  };
};

/** Makes the next open give a file holding `content`. */
const openFile = (content: string | Buffer) => {
  const bytes = Buffer.from(content);
  const handle = {
    stat: vi.fn().mockResolvedValue({ size: bytes.length }),
    close: vi.fn().mockResolvedValue(undefined),
    createReadStream: vi.fn(
      ({ start = 0, end = bytes.length - 1 } = {}): Readable =>
        Readable.from([bytes.subarray(start, end + 1)]),
    ),
  };
  openMock.mockResolvedValue(handle);
  return handle;
};

const request = (headers?: Record<string, string>) =>
  new Request("http://localhost/content", { headers });

describe("media content response", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getStoragePathMock.mockReturnValue("/files/any");
  });

  it("closes the opened file handle when a range header is invalid", async () => {
    const fakeHandle = openFile(Buffer.alloc(100));

    const response = await createInlineOriginalContentResponse({
      request: request({
        range: "bytes=abc-def",
      }),
      file: makeFile(),
    });
    expect(response.status).toBe(416);
    expect(response.headers.get("content-range")).toBe("bytes */100");
    expect(response.headers.get("cache-control")).toBe("no-store");

    expect(fakeHandle.close).toHaveBeenCalledTimes(1);
    expect(fakeHandle.createReadStream).not.toHaveBeenCalled();
  });

  it("rejects unsupported viewer kinds before opening the file", async () => {
    await expect(
      createInlineOriginalContentResponse({
        request: request(),
        file: makeFile({
          viewerKind: null,
        }),
      }),
    ).rejects.toMatchObject({
      name: MediaContentError.name,
      status: 404,
    });

    expect(openMock).not.toHaveBeenCalled();
    expect(getStoragePathMock).not.toHaveBeenCalled();
  });

  it("streams successfully and closes the handed-off file descriptor", async () => {
    const fakeHandle = openFile("hello world");

    const response = await createInlineOriginalContentResponse({
      request: request(),
      file: makeFile({
        sizeBytes: 11,
      }),
    });

    expect(response.status).toBe(200);
    expect(response.headers.get("content-length")).toBe("11");
    // Media the viewer plays stays outside the sandbox.
    expect(response.headers.has("content-security-policy")).toBe(false);
    await expect(response.text()).resolves.toBe("hello world");
    await vi.waitFor(() => {
      expect(fakeHandle.close).toHaveBeenCalledTimes(1);
    });
  });

  it("bounds open-ended video ranges to the inline media chunk size", async () => {
    const size = 2 * 1024 * 1024 + 100;
    const fakeHandle = openFile(Buffer.alloc(size));
    const response = await createInlineOriginalContentResponse({
      request: request({ range: "bytes=0-" }),
      file: makeFile({ sizeBytes: size }),
    });

    expect(response.status).toBe(206);
    expect(response.headers.get("content-length")).toBe(
      String(2 * 1024 * 1024),
    );
    expect(response.headers.get("content-range")).toBe(
      `bytes 0-${2 * 1024 * 1024 - 1}/${size}`,
    );
    expect(fakeHandle.createReadStream).toHaveBeenCalledWith(
      expect.objectContaining({
        start: 0,
        end: 2 * 1024 * 1024 - 1,
        highWaterMark: 512 * 1024,
      }),
    );
    const body = await response.arrayBuffer();
    expect(body.byteLength).toBe(2 * 1024 * 1024);
  });

  it("labels text with its revision and refuses a range of an older one", async () => {
    const text = "line one\nline two\n";
    const fakeHandle = openFile(text);
    const file = makeFile({
      name: "notes.txt",
      mimeType: "text/plain",
      viewerKind: "text",
      sizeBytes: text.length,
      storageRevision: 3,
    });
    const read = (headers: Record<string, string>, revisionNow = 3) => {
      findFileByIdMock.mockResolvedValueOnce({ storageRevision: revisionNow });
      return createInlineOriginalContentResponse({
        request: request(headers),
        file,
      });
    };

    const part = await read({ range: "bytes=9-" });
    expect(part.status).toBe(206);
    expect(part.headers.get("etag")).toBe('"3"');
    await expect(part.text()).resolves.toBe("line two\n");

    const same = await read({ range: "bytes=9-", "if-range": '"3"' });
    expect(same.status).toBe(206);
    await expect(same.text()).resolves.toBe("line two\n");

    const changed = await read({ range: "bytes=9-", "if-range": '"2"' });
    expect(changed.status).toBe(200);
    expect(changed.headers.get("etag")).toBe('"3"');
    await expect(changed.text()).resolves.toBe(text);

    // A change that finished after the record was read: the open bytes may
    // be the new ones, so they must not go out under the old tag.
    fakeHandle.close.mockClear();
    await expect(
      read({ range: "bytes=9-", "if-range": '"3"' }, 4),
    ).rejects.toMatchObject({ status: 503 });
    expect(fakeHandle.close).toHaveBeenCalled();
  });

  it("shows private HTML inline but never lets it run scripts", async () => {
    openFile("<h1>private</h1>");
    const response = await createInlineOriginalContentResponse({
      request: request(),
      file: makeFile({
        name: "private.html",
        mimeType: "text/html",
        sizeBytes: 16,
        viewerKind: "text",
      }),
    });

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("text/html");
    expect(response.headers.get("content-disposition")).toBe(
      "inline; filename*=UTF-8''private.html",
    );
    expect(response.headers.get("content-security-policy")).toMatch(
      /^sandbox;/,
    );
    expect(await response.text()).toBe("<h1>private</h1>");
  });

  it("shows uploaded JavaScript as text, so a page can never run it", async () => {
    openFile("alert(1);");
    const response = await createInlineOriginalContentResponse({
      request: request(),
      file: makeFile({
        name: "payload.js",
        mimeType: "text/javascript",
        sizeBytes: 9,
        viewerKind: "text",
      }),
    });

    expect(response.headers.get("content-type")).toBe(
      "text/plain; charset=utf-8",
    );
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(await response.text()).toBe("alert(1);");
  });

  it("streams declared JPEG bytes with a HEIC name without conversion", async () => {
    const bytes = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
    openFile(bytes);
    const response = await createPublicShareContentResponse({
      request: request(),
      downloadDisabled: false,
      file: makeFile({
        name: "photo.heic",
        mimeType: "image/jpeg",
        viewerKind: "image",
      }),
    });
    expect(response.headers.get("content-type")).toBe("image/jpeg");
    expect(Buffer.from(await response.arrayBuffer())).toEqual(bytes);
  });

  it("cancels and closes an attachment stream blocked by download policy", async () => {
    const nodeStream = new Readable({
      read() {
        // Keep stream open until policy cancellation.
      },
    });
    const destroySpy = vi.spyOn(nodeStream, "destroy");
    const fakeHandle = openFile(Buffer.alloc(16));
    fakeHandle.createReadStream.mockReturnValueOnce(nodeStream);

    await expect(
      createPublicShareContentResponse({
        request: request(),
        downloadDisabled: true,
        file: makeFile({
          name: "payload.html",
          mimeType: "text/html",
          sizeBytes: 16,
          viewerKind: "text",
        }),
      }),
    ).rejects.toMatchObject({
      code: "SHARE_DOWNLOAD_DISABLED",
      status: 403,
    });

    expect(destroySpy).toHaveBeenCalledTimes(1);
    expect(fakeHandle.close).toHaveBeenCalledTimes(1);
  });

  it("marks the file missing when original bytes are gone", async () => {
    const error = Object.assign(new Error("missing"), { code: "ENOENT" });
    openMock.mockRejectedValueOnce(error);
    markFileStorageMissingMock.mockResolvedValueOnce(true);

    await expect(
      createInlineOriginalContentResponse({
        request: request(),
        file: makeFile(),
      }),
    ).rejects.toMatchObject({
      name: MediaContentError.name,
      status: 404,
    });

    expect(markFileStorageMissingMock).toHaveBeenCalledWith("file-1", 0);
  });

  it("does not mark a file missing that moved while it was opening", async () => {
    const error = Object.assign(new Error("moved"), { code: "ENOENT" });
    openMock.mockRejectedValueOnce(error);
    markFileStorageMissingMock.mockResolvedValueOnce(false);

    await expect(
      createInlineOriginalContentResponse({
        request: request(),
        file: makeFile({ storageRevision: 3 }),
      }),
    ).rejects.toMatchObject({ status: 503 });
    expect(markFileStorageMissingMock).toHaveBeenCalledWith("file-1", 3);
  });
});
