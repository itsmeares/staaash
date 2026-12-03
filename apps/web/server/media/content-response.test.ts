import { Readable } from "node:stream";

import { afterEach, describe, expect, it, vi } from "vite-plus/test";

const openMock = vi.fn();
const getStoragePathMock = vi.fn();
const markFileStorageMissingMock = vi.fn();
const findFileByIdMock = vi.fn(async () => ({}));
const convertHeicToJpegMock = vi.fn();

vi.mock("@/server/storage-read-guard", () => ({
  assertStorageEntityReadable: vi.fn(async () => undefined),
}));

vi.mock("node:fs/promises", () => ({
  open: openMock,
}));

vi.mock("@/server/storage", () => ({
  getStoragePath: getStoragePathMock,
}));

vi.mock("@/server/files/repository", () => ({
  prismaFilesRepository: {
    markFileStorageMissing: markFileStorageMissingMock,
    findFileById: findFileByIdMock,
  },
}));

vi.mock("@/server/media/heic-converter", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/server/media/heic-converter")>();
  return {
    ...actual,
    convertHeicToJpeg: convertHeicToJpegMock,
  };
});

const makeFile = (
  overrides: Partial<{
    id: string;
    ownerUserId: string;
    ownerStorageId: string;
    folderId: string | null;
    name: string;
    mimeType: string;
    sizeBytes: number;
    viewerKind: "audio" | "image" | "pdf" | "text" | "video" | null;
    deletedAt: Date | null;
    createdAt: Date;
    updatedAt: Date;
    storageKey: string;
    storageStatus: "available" | "missing";
    storageCheckedAt: Date | null;
    storageMissingAt: Date | null;
    contentChecksum: string | null;
    storageRevision: number;
  }> = {},
) => ({
  id: "file-1",
  ownerUserId: "member-1",
  ownerStorageId: "member-1",
  folderId: null,
  name: "clip.mp4",
  mimeType: "video/mp4",
  sizeBytes: 100,
  viewerKind: "video" as const,
  deletedAt: null,
  createdAt: new Date("2026-04-06T12:00:00.000Z"),
  updatedAt: new Date("2026-04-06T12:00:00.000Z"),
  storageKey: "files/member-1/clip.mp4",
  storageStatus: "available" as const,
  storageCheckedAt: null,
  storageMissingAt: null,
  contentChecksum: null,
  locked: false,
  ...overrides,
});

describe("media content response", () => {
  afterEach(() => {
    vi.clearAllMocks();
    vi.resetModules();
  });

  it("closes the opened file handle when a range header is invalid", async () => {
    const fakeHandle = {
      stat: vi.fn().mockResolvedValue({ size: 100 }),
      close: vi.fn().mockResolvedValue(undefined),
      createReadStream: vi.fn(),
    };
    openMock.mockResolvedValueOnce(fakeHandle);
    getStoragePathMock.mockReturnValueOnce("C:\\temp\\clip.mp4");

    const { createInlineOriginalContentResponse, MediaContentError } =
      await import("@/server/media/content-response");

    await expect(
      createInlineOriginalContentResponse({
        request: new Request("http://localhost/content", {
          headers: {
            range: "bytes=abc-def",
          },
        }),
        file: makeFile(),
      }),
    ).rejects.toMatchObject({
      name: MediaContentError.name,
      status: 416,
      headers: {
        "content-range": "bytes */100",
      },
    });

    expect(fakeHandle.close).toHaveBeenCalledTimes(1);
    expect(fakeHandle.createReadStream).not.toHaveBeenCalled();
  });

  it("rejects unsupported viewer kinds before opening the file", async () => {
    const { createInlineOriginalContentResponse, MediaContentError } =
      await import("@/server/media/content-response");

    await expect(
      createInlineOriginalContentResponse({
        request: new Request("http://localhost/content"),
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
    const fakeHandle = {
      stat: vi.fn().mockResolvedValue({ size: 11 }),
      close: vi.fn().mockResolvedValue(undefined),
      createReadStream: vi.fn(() =>
        Readable.from([Buffer.from("hello world")]),
      ),
    };
    openMock.mockResolvedValueOnce(fakeHandle);
    getStoragePathMock.mockReturnValueOnce("C:\\temp\\clip.mp4");

    const { createInlineOriginalContentResponse } =
      await import("@/server/media/content-response");

    const response = await createInlineOriginalContentResponse({
      request: new Request("http://localhost/content"),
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
    const fakeHandle = {
      stat: vi.fn().mockResolvedValue({ size }),
      close: vi.fn().mockResolvedValue(undefined),
      createReadStream: vi.fn(
        ({ start, end }: { start: number; end: number }) =>
          Readable.from([Buffer.alloc(end - start + 1)]),
      ),
    };
    openMock.mockResolvedValueOnce(fakeHandle);
    getStoragePathMock.mockReturnValueOnce("C:\\temp\\clip.mp4");

    const { createInlineOriginalContentResponse } =
      await import("@/server/media/content-response");
    const response = await createInlineOriginalContentResponse({
      request: new Request("http://localhost/content", {
        headers: { range: "bytes=0-" },
      }),
      file: makeFile({ sizeBytes: size }),
    });

    expect(response.status).toBe(206);
    expect(response.headers.get("content-length")).toBe(
      String(2 * 1024 * 1024),
    );
    expect(response.headers.get("content-range")).toBe(
      `bytes 0-${2 * 1024 * 1024 - 1}/${size}`,
    );
    expect(fakeHandle.createReadStream).toHaveBeenCalledWith({
      start: 0,
      end: 2 * 1024 * 1024 - 1,
      highWaterMark: 512 * 1024,
    });
    const body = await response.arrayBuffer();
    expect(body.byteLength).toBe(2 * 1024 * 1024);
  });

  it("labels text with its revision and refuses a range of an older one", async () => {
    const text = "line one\nline two\n";
    const fakeHandle = {
      stat: vi.fn().mockResolvedValue({ size: text.length }),
      close: vi.fn().mockResolvedValue(undefined),
      createReadStream: vi.fn(
        ({
          start = 0,
          end = text.length - 1,
        }: {
          start?: number;
          end?: number;
        }) => Readable.from([Buffer.from(text.slice(start, end + 1))]),
      ),
    };
    openMock.mockResolvedValue(fakeHandle);
    getStoragePathMock.mockReturnValue("/data/notes.txt");
    const file = makeFile({
      name: "notes.txt",
      mimeType: "text/plain",
      viewerKind: "text",
      sizeBytes: text.length,
      storageRevision: 3,
    });
    const { createInlineOriginalContentResponse } =
      await import("@/server/media/content-response");
    const read = (headers: Record<string, string>, revisionNow = 3) => {
      findFileByIdMock.mockResolvedValueOnce({ storageRevision: revisionNow });
      return createInlineOriginalContentResponse({
        request: new Request("http://localhost/content", { headers }),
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
    const fakeHandle = {
      stat: vi.fn().mockResolvedValue({ size: 16 }),
      close: vi.fn().mockResolvedValue(undefined),
      createReadStream: vi.fn(() =>
        Readable.from([Buffer.from("<h1>private</h1>")]),
      ),
    };
    openMock.mockResolvedValueOnce(fakeHandle);
    getStoragePathMock.mockReturnValueOnce("C:\\temp\\private.html");

    const { createInlineOriginalContentResponse } =
      await import("@/server/media/content-response");
    const response = await createInlineOriginalContentResponse({
      request: new Request("http://localhost/content"),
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

  it("applies public policy to emitted JPEG after HEIC conversion", async () => {
    const jpegBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xd9]);
    const fakeHandle = {
      stat: vi.fn().mockResolvedValue({ size: 12 }),
      readFile: vi.fn().mockResolvedValue(Buffer.from("heic-source")),
      close: vi.fn().mockResolvedValue(undefined),
      createReadStream: vi.fn(),
    };
    openMock.mockResolvedValueOnce(fakeHandle);
    getStoragePathMock.mockReturnValueOnce("C:\\temp\\photo.heic");
    convertHeicToJpegMock.mockResolvedValueOnce(jpegBytes.buffer);

    const { createPublicShareContentResponse } =
      await import("@/server/media/public-share-content-response");
    const response = await createPublicShareContentResponse({
      request: new Request("http://localhost/content"),
      downloadDisabled: false,
      file: makeFile({
        name: "photo.heic",
        mimeType: "image/heic",
        sizeBytes: 12,
        viewerKind: "image",
      }),
    });

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("image/jpeg");
    expect(response.headers.get("content-disposition")).toBe(
      "inline; filename*=UTF-8''photo.heic",
    );
    expect(response.headers.get("content-security-policy")).toBe(
      "sandbox; default-src 'none'; form-action 'none'; base-uri 'none'",
    );
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(jpegBytes);
    expect(convertHeicToJpegMock).toHaveBeenCalledWith(
      Buffer.from("heic-source"),
    );
  });

  it("streams declared JPEG bytes with a HEIC name without conversion", async () => {
    const bytes = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
    openMock.mockResolvedValueOnce({
      stat: vi.fn().mockResolvedValue({ size: bytes.length }),
      close: vi.fn().mockResolvedValue(undefined),
      createReadStream: vi.fn(() => Readable.from([bytes])),
    });
    getStoragePathMock.mockReturnValueOnce("photo.heic");
    const { createPublicShareContentResponse } =
      await import("./public-share-content-response");
    const response = await createPublicShareContentResponse({
      request: new Request("http://localhost/content"),
      downloadDisabled: false,
      file: makeFile({
        name: "photo.heic",
        mimeType: "image/jpeg",
        viewerKind: "image",
      }),
    });
    expect(response.headers.get("content-type")).toBe("image/jpeg");
    expect(Buffer.from(await response.arrayBuffer())).toEqual(bytes);
    expect(convertHeicToJpegMock).not.toHaveBeenCalled();
  });

  it("does not fall back to original HEIC bytes when conversion fails", async () => {
    const fakeHandle = {
      stat: vi.fn().mockResolvedValue({ size: 12 }),
      readFile: vi.fn().mockResolvedValue(Buffer.from("heic-source")),
      close: vi.fn().mockResolvedValue(undefined),
      createReadStream: vi.fn(),
    };
    openMock.mockResolvedValueOnce(fakeHandle);
    getStoragePathMock.mockReturnValueOnce("C:\\temp\\photo.heif");
    convertHeicToJpegMock.mockRejectedValueOnce(
      new Error("HEIF conversion failed"),
    );

    const { createPublicShareContentResponse } =
      await import("@/server/media/public-share-content-response");

    await expect(
      createPublicShareContentResponse({
        request: new Request("http://localhost/content"),
        downloadDisabled: false,
        file: makeFile({
          name: "photo.heif",
          mimeType: "image/heif",
          sizeBytes: 12,
          viewerKind: "image",
        }),
      }),
    ).rejects.toThrow("HEIF conversion failed");

    expect(fakeHandle.readFile).toHaveBeenCalledTimes(1);
    expect(fakeHandle.createReadStream).not.toHaveBeenCalled();
    expect(fakeHandle.close).toHaveBeenCalledTimes(1);
  });

  it("cancels and closes an attachment stream blocked by download policy", async () => {
    const nodeStream = new Readable({
      read() {
        // Keep stream open until policy cancellation.
      },
    });
    const destroySpy = vi.spyOn(nodeStream, "destroy");
    const fakeHandle = {
      stat: vi.fn().mockResolvedValue({ size: 16 }),
      close: vi.fn().mockResolvedValue(undefined),
      createReadStream: vi.fn(() => nodeStream),
    };
    openMock.mockResolvedValueOnce(fakeHandle);
    getStoragePathMock.mockReturnValueOnce("C:\\temp\\payload.html");

    const { createPublicShareContentResponse } =
      await import("@/server/media/public-share-content-response");

    await expect(
      createPublicShareContentResponse({
        request: new Request("http://localhost/content"),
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
    getStoragePathMock.mockReturnValueOnce("C:\\temp\\missing.mp4");
    markFileStorageMissingMock.mockResolvedValueOnce(undefined);

    const { createInlineOriginalContentResponse, MediaContentError } =
      await import("@/server/media/content-response");

    await expect(
      createInlineOriginalContentResponse({
        request: new Request("http://localhost/content"),
        file: makeFile(),
      }),
    ).rejects.toMatchObject({
      name: MediaContentError.name,
      status: 404,
    });

    expect(markFileStorageMissingMock).toHaveBeenCalledWith("file-1");
  });

  it("does not mark a file missing that moved while it was opening", async () => {
    const error = Object.assign(new Error("moved"), { code: "ENOENT" });
    openMock.mockRejectedValueOnce(error);
    getStoragePathMock.mockReturnValueOnce("/data/old/clip.mp4");
    findFileByIdMock.mockResolvedValueOnce({ storageRevision: 4 });

    const { createInlineOriginalContentResponse } =
      await import("@/server/media/content-response");

    await expect(
      createInlineOriginalContentResponse({
        request: new Request("http://localhost/content"),
        file: makeFile({ storageRevision: 3 }),
      }),
    ).rejects.toMatchObject({ status: 503 });
    expect(markFileStorageMissingMock).not.toHaveBeenCalled();
  });
});
