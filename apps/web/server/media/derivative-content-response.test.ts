import { mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vite-plus/test";

import type { StoredFile } from "@/server/files/types";

const PUBLIC_SHARE_CONTENT_SECURITY_POLICY =
  "sandbox; default-src 'none'; form-action 'none'; base-uri 'none'";

const mocks = vi.hoisted(() => ({
  findFirst: vi.fn(),
  assertStorageEntityReadable: vi.fn(async () => undefined),
  assertThumbnailReadable: vi.fn(async () => undefined),
  getStoragePath: vi.fn(),
  getSystemSettings: vi.fn(),
  markFileStorageMissing: vi.fn(),
  scheduleDerivativeGenerate: vi.fn(),
  touchDerivativeViewed: vi.fn(),
}));

vi.mock("@/server/storage-read-guard", () => ({
  assertStorageEntityReadable: mocks.assertStorageEntityReadable,
  assertThumbnailReadable: mocks.assertThumbnailReadable,
}));

vi.mock("@staaash/db/media-derivatives", async () => ({
  findDerivative: mocks.findFirst,
  findReadyDerivative: mocks.findFirst,
  DERIVATIVE_KIND_PHOTO: "photo",
  DERIVATIVE_KIND_PREVIEW: "preview",
  DERIVATIVE_KIND_THUMBNAIL: "thumbnail",
  DERIVATIVE_PROFILE_1080P: "preview-1080p",
  DERIVATIVE_PROFILE_PHOTO: "photo-jpeg",
  DERIVATIVE_PROFILE_THUMB: "thumb-480",
  canHaveThumbnail: (await import("@staaash/config/media-types"))
    .canHaveThumbnail,
  DERIVATIVE_STATUS_FAILED: "failed",
  DERIVATIVE_STATUS_PROCESSING: "processing",
  DERIVATIVE_STATUS_QUEUED: "queued",
  DERIVATIVE_STATUS_READY: "ready",
  DERIVATIVE_STATUS_STALE: "stale",
  isDerivativeKindEnabled: (
    await vi.importActual<typeof import("@staaash/db/media-derivatives")>(
      "@staaash/db/media-derivatives",
    )
  ).isDerivativeKindEnabled,
  scheduleDerivativeGenerate: mocks.scheduleDerivativeGenerate,
  touchDerivativeViewed: mocks.touchDerivativeViewed,
}));

vi.mock("@/server/settings", () => ({
  getSystemSettings: mocks.getSystemSettings,
}));

vi.mock("@/server/storage", () => ({
  getStoragePath: mocks.getStoragePath,
}));

vi.mock("@/server/files/repository", () => ({
  filesRepository: {
    markFileStorageMissing: mocks.markFileStorageMissing,
    findFileById: async () => ({}),
  },
}));

const fixedNow = new Date("2026-07-20T12:00:00.000Z");

const makeVideoFile = (overrides: Partial<StoredFile> = {}): StoredFile => ({
  id: "video-1",
  ownerUserId: "member-1",
  ownerStorageId: "member-1",
  folderId: "folder-1",
  name: "clip.mp4",
  mimeType: "video/mp4",
  locked: false,
  sizeBytes: 16,
  viewerKind: "video",
  deletedAt: null,
  createdAt: fixedNow,
  updatedAt: fixedNow,
  modifiedAt: fixedNow,
  storageKey: "original",
  storageStatus: "available",
  storageCheckedAt: null,
  storageMissingAt: null,
  contentChecksum: null,
  ...overrides,
});

describe("public derivative content responses", () => {
  let tempDir = "";
  const paths = new Map<string, string>();

  beforeAll(async () => {
    tempDir = await mkdtemp(path.join(os.tmpdir(), "staaash-derivative-"));
    const fixtures = {
      derivative: "0123456789",
      original: "<h1>fallback</h1>",
      unsafeDerivative: "<svg><script /></svg>",
    };
    for (const [storageKey, bytes] of Object.entries(fixtures)) {
      const fixturePath = path.join(tempDir, storageKey);
      await writeFile(fixturePath, bytes, "utf8");
      paths.set(storageKey, fixturePath);
    }
  });

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.touchDerivativeViewed.mockResolvedValue(undefined);
    mocks.getSystemSettings.mockResolvedValue({
      mediaThumbnailsEnabled: true,
      mediaPreviewEnabled: true,
      mediaPreviewGenerateOnFirstView: true,
      mediaPreviewThresholdBytes: 1n,
    });
    mocks.getStoragePath.mockImplementation((storageKey: string) =>
      paths.get(storageKey),
    );
  });

  afterAll(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it("uses emitted safe derivative MIME for 206 policy headers", async () => {
    const { createPublicReadyDerivativeContentResponse } =
      await import("./public-share-content-response");
    const response = await createPublicReadyDerivativeContentResponse({
      request: new Request("http://localhost/poster", {
        headers: { range: "bytes=2-5" },
      }),
      downloadDisabled: false,
      derivative: {
        id: "derivative-1",
        storageKey: "derivative",
        sizeBytes: 10n,
        mimeType: "ViDeO/Mp4; codecs=avc1",
      },
      fileName: "generated.mp4",
    });

    expect(response.status).toBe(206);
    expect(response.headers.get("content-type")).toBe("video/mp4");
    expect(response.headers.get("content-disposition")).toMatch(/^inline;/u);
    expect(response.headers.get("content-range")).toBe("bytes 2-5/10");
    expect(response.headers.get("content-security-policy")).toBe(
      PUBLIC_SHARE_CONTENT_SECURITY_POLICY,
    );
    expect(await response.text()).toBe("2345");
  });

  it("serves a ready MP4 preview inline for an unsafe original when downloads are disabled", async () => {
    mocks.findFirst.mockResolvedValue({
      id: "derivative-1",
      status: "ready",
      storageKey: "derivative",
      sizeBytes: 10n,
      mimeType: "video/mp4",
    });
    const { createPublicShareContentResponse } =
      await import("./public-share-content-response");

    const response = await createPublicShareContentResponse({
      request: new Request("http://localhost/content"),
      downloadDisabled: true,
      file: makeVideoFile({
        name: "source.mov",
        mimeType: "video/quicktime",
      }),
    });

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("video/mp4");
    expect(response.headers.get("content-disposition")).toMatch(/^inline;/u);
    expect(response.headers.get("content-security-policy")).toBe(
      PUBLIC_SHARE_CONTENT_SECURITY_POLICY,
    );
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(mocks.assertStorageEntityReadable).toHaveBeenCalledWith(
      "derivative",
      "derivative-1",
    );
    expect(await response.text()).toBe("0123456789");
  });

  it("fails a ready derivative with missing MIME closed", async () => {
    mocks.findFirst.mockResolvedValue({
      id: "derivative-1",
      status: "ready",
      storageKey: "unsafeDerivative",
      sizeBytes: 21n,
      mimeType: null,
    });
    const { createPublicShareContentResponse } =
      await import("./public-share-content-response");

    const response = await createPublicShareContentResponse({
      request: new Request("http://localhost/content"),
      downloadDisabled: false,
      file: makeVideoFile(),
    });

    expect(response.headers.get("content-type")).toBe(
      "application/octet-stream",
    );
    expect(response.headers.get("content-disposition")).toMatch(
      /^attachment;/u,
    );
  });

  it("forces a non-allowlisted derivative MIME to attachment", async () => {
    const { createPublicReadyDerivativeContentResponse } =
      await import("./public-share-content-response");
    const response = await createPublicReadyDerivativeContentResponse({
      request: new Request("http://localhost/poster"),
      downloadDisabled: false,
      derivative: {
        id: "derivative-2",
        storageKey: "unsafeDerivative",
        sizeBytes: 21n,
        mimeType: "image/svg+xml",
      },
      fileName: "generated.svg",
    });

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe(
      "application/octet-stream",
    );
    expect(response.headers.get("content-disposition")).toMatch(
      /^attachment;/u,
    );
    expect(response.headers.get("content-security-policy")).toBe(
      PUBLIC_SHARE_CONTENT_SECURITY_POLICY,
    );
    expect(await response.text()).toBe("<svg><script /></svg>");
  });

  it("cancels an unsafe derivative blocked by download policy", async () => {
    const { createPublicReadyDerivativeContentResponse } =
      await import("./public-share-content-response");

    await expect(
      createPublicReadyDerivativeContentResponse({
        request: new Request("http://localhost/poster"),
        downloadDisabled: true,
        derivative: {
          id: "derivative-3",
          storageKey: "unsafeDerivative",
          sizeBytes: 21n,
          mimeType: "image/svg+xml",
        },
        fileName: "generated.svg",
      }),
    ).rejects.toMatchObject({
      code: "SHARE_DOWNLOAD_DISABLED",
      status: 403,
    });

    const originalPath = paths.get("unsafeDerivative")!;
    const movedPath = `${originalPath}.moved`;
    await rename(originalPath, movedPath);
    await rename(movedPath, originalPath);
  });

  it("re-evaluates original MIME when derivative lookup falls back", async () => {
    mocks.findFirst
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ status: "processing" });
    const { createPublicShareContentResponse } =
      await import("./public-share-content-response");
    const response = await createPublicShareContentResponse({
      request: new Request("http://localhost/content"),
      downloadDisabled: false,
      file: makeVideoFile({
        name: "disguised.html",
        mimeType: "text/html; charset=UTF-8",
        sizeBytes: 17,
      }),
    });

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe(
      "application/octet-stream",
    );
    expect(response.headers.get("content-disposition")).toMatch(
      /^attachment;/u,
    );
    expect(response.headers.get("content-security-policy")).toBe(
      PUBLIC_SHARE_CONTENT_SECURITY_POLICY,
    );
    expect(await response.text()).toBe("<h1>fallback</h1>");
  });

  it.each([
    ["a copy that was cleaned up", new Date(), 1],
    ["not a cancelled one", null, 0],
  ])("makes %s again on first view", async (_name, generatedAt, times) => {
    mocks.findFirst
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ status: "stale", generatedAt });
    const { createInlineContentResponse } =
      await import("./derivative-content-response");

    await createInlineContentResponse({
      request: new Request("http://localhost/content"),
      file: makeVideoFile(),
    });

    await new Promise((resolve) => setTimeout(resolve));
    expect(mocks.scheduleDerivativeGenerate).toHaveBeenCalledTimes(times);
  });

  it("does not queue first-view generation when that trigger is disabled", async () => {
    mocks.findFirst.mockResolvedValueOnce(null).mockResolvedValueOnce(null);
    mocks.getSystemSettings.mockResolvedValueOnce({
      mediaPreviewEnabled: true,
      mediaPreviewGenerateOnFirstView: false,
      mediaPreviewThresholdBytes: 1n,
    });
    const { createInlineContentResponse } =
      await import("./derivative-content-response");

    const response = await createInlineContentResponse({
      request: new Request("http://localhost/content"),
      file: makeVideoFile(),
    });

    await expect(response.text()).resolves.toBe("<h1>fallback</h1>");
    await vi.waitFor(() => expect(mocks.getSystemSettings).toHaveBeenCalled());
    expect(mocks.scheduleDerivativeGenerate).not.toHaveBeenCalled();
  });

  it("serves a ready thumbnail that the browser checks back on", async () => {
    const thumbnail = {
      id: "thumb-1",
      status: "ready",
      storageKey: "derivative",
      sizeBytes: 10n,
      mimeType: "image/jpeg",
      lastViewedAt: fixedNow,
      storageRevision: 1,
      generatedAt: fixedNow,
    };
    const { createThumbnailResponse } =
      await import("./derivative-content-response");
    const get = (etag?: string) =>
      createThumbnailResponse({
        request: new Request("http://localhost/thumbnail", {
          headers: etag ? { "if-none-match": etag } : {},
        }),
        file: makeVideoFile(),
      });

    mocks.findFirst.mockResolvedValueOnce(thumbnail);
    const first = await get();
    expect(first.status).toBe(200);
    expect(first.headers.get("content-type")).toBe("image/jpeg");
    expect(first.headers.get("cache-control")).toBe("private, no-cache");
    expect(first.headers.get("vary")).toBe("Cookie, Authorization");
    await expect(first.text()).resolves.toBe("0123456789");
    const etag = first.headers.get("etag")!;

    mocks.findFirst.mockResolvedValueOnce(thumbnail);
    const unchanged = await get(etag);
    expect(unchanged.status).toBe(304);
    expect(unchanged.headers.get("etag")).toBe(etag);
    await expect(unchanged.text()).resolves.toBe("");

    // A replaced file gets a rebuilt thumbnail behind the same URL.
    mocks.findFirst.mockResolvedValueOnce({
      ...thumbnail,
      generatedAt: new Date(fixedNow.getTime() + 1000),
    });
    const rebuilt = await get(etag);
    expect(rebuilt.status).toBe(200);
    expect(rebuilt.headers.get("etag")).not.toBe(etag);
  });

  it.each([
    ["video.mp4", "video/mp4"],
    ["photo.HEIC", "application/octet-stream"],
    ["photo.heif", ""],
  ])(
    "queues a missing thumbnail for %s on first view",
    async (name, mimeType) => {
      mocks.findFirst.mockResolvedValueOnce(null);
      const { createThumbnailResponse } =
        await import("./derivative-content-response");

      await expect(
        createThumbnailResponse({
          request: new Request("http://localhost/thumbnail"),
          file: makeVideoFile({ name, mimeType }),
        }),
      ).rejects.toMatchObject({ status: 404 });
      expect(mocks.scheduleDerivativeGenerate).toHaveBeenCalledWith(
        expect.objectContaining({
          fileId: "video-1",
          kind: "thumbnail",
          reason: "first-view",
        }),
      );
    },
  );

  it("queues a missing thumbnail while video copies and first view are off", async () => {
    mocks.findFirst.mockResolvedValueOnce(null);
    mocks.getSystemSettings.mockResolvedValueOnce({
      mediaThumbnailsEnabled: true,
      mediaPreviewEnabled: false,
      mediaPreviewGenerateOnFirstView: false,
    });
    const { createThumbnailResponse } =
      await import("./derivative-content-response");

    await expect(
      createThumbnailResponse({
        request: new Request("http://localhost/thumbnail"),
        file: makeVideoFile({ name: "photo.jpg", mimeType: "image/jpeg" }),
      }),
    ).rejects.toMatchObject({ status: 404 });
    expect(mocks.scheduleDerivativeGenerate).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "thumbnail" }),
    );
  });

  it("does not queue a missing thumbnail while thumbnails are off", async () => {
    mocks.findFirst.mockResolvedValueOnce(null);
    mocks.getSystemSettings.mockResolvedValueOnce({
      mediaThumbnailsEnabled: false,
      mediaPreviewEnabled: true,
      mediaPreviewGenerateOnFirstView: true,
    });
    const { createThumbnailResponse } =
      await import("./derivative-content-response");

    await expect(
      createThumbnailResponse({
        request: new Request("http://localhost/thumbnail"),
        file: makeVideoFile({ name: "photo.jpg", mimeType: "image/jpeg" }),
      }),
    ).rejects.toMatchObject({ status: 404 });
    expect(mocks.scheduleDerivativeGenerate).not.toHaveBeenCalled();
  });

  it("does not queue again after a failed thumbnail", async () => {
    mocks.findFirst.mockResolvedValueOnce({
      id: "thumb-1",
      status: "failed",
      storageKey: null,
      sizeBytes: null,
      mimeType: null,
    });
    const { createThumbnailResponse } =
      await import("./derivative-content-response");

    await expect(
      createThumbnailResponse({
        request: new Request("http://localhost/thumbnail"),
        file: makeVideoFile(),
      }),
    ).rejects.toMatchObject({ status: 404 });
    expect(mocks.scheduleDerivativeGenerate).not.toHaveBeenCalled();
  });

  describe("photos the browser cannot draw", () => {
    const rawPhoto = (overrides: Partial<StoredFile> = {}) =>
      makeVideoFile({
        name: "DSC_0001.NEF",
        mimeType: "application/octet-stream",
        viewerKind: "image",
        storageKey: "original",
        ...overrides,
      });

    it("shows a share visitor the saved JPEG, never the RAW bytes", async () => {
      mocks.findFirst.mockResolvedValue({
        id: "photo-1",
        status: "ready",
        storageKey: "derivative",
        sizeBytes: 10n,
        mimeType: "image/jpeg",
      });
      const { createPublicShareContentResponse } =
        await import("./public-share-content-response");

      const response = await createPublicShareContentResponse({
        request: new Request("http://localhost/content"),
        downloadDisabled: true,
        file: rawPhoto(),
      });

      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toBe("image/jpeg");
      expect(response.headers.get("content-disposition")).toMatch(/^inline;/u);
      expect(mocks.findFirst).toHaveBeenCalledWith(
        "video-1",
        "photo",
        "photo-jpeg",
      );
      expect(mocks.getStoragePath).not.toHaveBeenCalledWith("original");
      expect(await response.text()).toBe("0123456789");
    });

    it("queues a missing preview and answers 503 instead of converting", async () => {
      mocks.findFirst.mockResolvedValueOnce(null);
      const { createInlineContentResponse } =
        await import("./derivative-content-response");

      await expect(
        createInlineContentResponse({
          request: new Request("http://localhost/content"),
          file: rawPhoto({ name: "IMG_0001.HEIC", mimeType: "image/heic" }),
        }),
      ).rejects.toMatchObject({ status: 503 });
      expect(mocks.scheduleDerivativeGenerate).toHaveBeenCalledWith({
        fileId: "video-1",
        kind: "photo",
        profile: "photo-jpeg",
        reason: "first-view",
      });
      expect(mocks.getStoragePath).not.toHaveBeenCalled();
    });

    it("queues it even with thumbnails off, since the photo cannot open without it", async () => {
      mocks.getSystemSettings.mockResolvedValue({
        mediaThumbnailsEnabled: false,
        mediaPreviewEnabled: false,
      });
      mocks.findFirst.mockResolvedValueOnce(null);
      const { createInlineContentResponse } =
        await import("./derivative-content-response");

      await expect(
        createInlineContentResponse({
          request: new Request("http://localhost/content"),
          file: rawPhoto({ name: "scan.tif", mimeType: "image/tiff" }),
        }),
      ).rejects.toMatchObject({ status: 503 });
      expect(mocks.scheduleDerivativeGenerate).toHaveBeenCalledTimes(1);
    });

    it.each([
      ["queued", 503, 0],
      ["processing", 503, 0],
      ["failed", 404, 0],
    ])(
      "answers a %s preview with %i and queues it %i times",
      async (status, code, queued) => {
        mocks.findFirst.mockResolvedValueOnce({
          id: "photo-1",
          status,
          storageKey: null,
          sizeBytes: null,
          mimeType: null,
        });
        const { createInlineContentResponse } =
          await import("./derivative-content-response");

        await expect(
          createInlineContentResponse({
            request: new Request("http://localhost/content"),
            file: rawPhoto(),
          }),
        ).rejects.toMatchObject({ status: code });
        expect(mocks.scheduleDerivativeGenerate).toHaveBeenCalledTimes(queued);
      },
    );
  });
});
