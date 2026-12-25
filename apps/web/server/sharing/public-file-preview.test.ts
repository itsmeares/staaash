import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import type { MediaDerivativeRecord } from "@staaash/db/media-derivatives";

import type { FileSummary } from "@/server/files/types";

const mocks = vi.hoisted(() => ({
  findDerivative: vi.fn(),
  scheduleDerivativeGenerate: vi.fn(),
  getStoragePath: vi.fn(),
  stat: vi.fn(),
  assertStorageEntityReadable: vi.fn(),
}));

vi.mock("node:fs/promises", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:fs/promises")>()),
  stat: mocks.stat,
}));

vi.mock("@staaash/db/media-derivatives", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@staaash/db/media-derivatives")>()),
  findDerivative: mocks.findDerivative,
  scheduleDerivativeGenerate: mocks.scheduleDerivativeGenerate,
}));

vi.mock("@/server/storage", () => ({
  getStoragePath: mocks.getStoragePath,
}));
vi.mock("@/server/storage-read-guard", () => ({
  assertStorageEntityReadable: mocks.assertStorageEntityReadable,
}));

const fixedNow = new Date("2026-07-20T12:00:00.000Z");

const videoFile: FileSummary = {
  id: "video-1",
  ownerUserId: "member-1",
  ownerStorageId: "member-1",
  folderId: "folder-1",
  name: "source.mov",
  mimeType: "video/quicktime",
  locked: false,
  sizeBytes: 10,
  viewerKind: "video",
  deletedAt: null,
  createdAt: fixedNow,
  updatedAt: fixedNow,
  modifiedAt: fixedNow,
};

const makeDerivative = (
  overrides: Partial<MediaDerivativeRecord> = {},
): MediaDerivativeRecord => ({
  id: "derivative-1",
  fileId: videoFile.id,
  kind: "preview",
  profile: "preview-1080p",
  status: "ready",
  storageKey: "derivatives/member-1/video-1/preview-1080p.mp4",
  mimeType: "video/mp4",
  sizeBytes: 10n,
  width: 1280,
  height: 720,
  durationSeconds: 2,
  videoCodec: "h264",
  audioCodec: "aac",
  error: null,
  lastViewedAt: null,
  lastSharedAt: null,
  generatedAt: fixedNow,
  generationJobId: null,
  storageRevision: 0,
  createdAt: fixedNow,
  updatedAt: fixedNow,
  ...overrides,
});

describe("public share file preview metadata", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getStoragePath.mockReturnValue("C:\\temp\\preview.mp4");
    mocks.stat.mockResolvedValue({ isFile: () => true });
  });

  it("exposes only a safe emitted MIME for a ready readable derivative", async () => {
    mocks.findDerivative.mockResolvedValue(
      makeDerivative({ mimeType: "ViDeO/Mp4; codecs=avc1" }),
    );
    const { getPublicShareFilePreview } = await import("./public-file-preview");

    const preview = await getPublicShareFilePreview(videoFile);

    expect(preview).toEqual({ safeInlineMimeType: "video/mp4" });
    expect(preview).not.toHaveProperty("storageKey");
    expect(preview).not.toHaveProperty("id");
  });

  it.each(["failed", "queued", "processing", "stale"])(
    "ignores a %s derivative record",
    async (status) => {
      mocks.findDerivative.mockResolvedValue(makeDerivative({ status }));
      const { getPublicShareFilePreview } =
        await import("./public-file-preview");

      await expect(getPublicShareFilePreview(videoFile)).resolves.toBeNull();
    },
  );

  it.each([
    ["missing record", null],
    ["missing storage key", makeDerivative({ storageKey: null })],
    ["missing size", makeDerivative({ sizeBytes: null })],
  ])("ignores a %s", async (_label, derivative) => {
    mocks.findDerivative.mockResolvedValue(derivative);
    const { getPublicShareFilePreview } = await import("./public-file-preview");

    await expect(getPublicShareFilePreview(videoFile)).resolves.toBeNull();
  });

  it("opens without a preview when the lookup fails", async () => {
    mocks.findDerivative.mockRejectedValue(new Error("busy"));
    const { getPublicShareFilePreview } = await import("./public-file-preview");

    await expect(getPublicShareFilePreview(videoFile)).resolves.toBeNull();
  });

  it("ignores a derivative whose storage object is missing", async () => {
    mocks.findDerivative.mockResolvedValue(makeDerivative());
    mocks.stat.mockRejectedValue(new Error("missing"));
    const { getPublicShareFilePreview } = await import("./public-file-preview");

    await expect(getPublicShareFilePreview(videoFile)).resolves.toBeNull();
  });

  it.each(["video/quicktime", "video/mp4; charset", ""])(
    "marks ready MIME %j as not native-inline without exposing it",
    async (mimeType) => {
      mocks.findDerivative.mockResolvedValue(makeDerivative({ mimeType }));
      const { getPublicShareFilePreview } =
        await import("./public-file-preview");

      await expect(getPublicShareFilePreview(videoFile)).resolves.toEqual({
        safeInlineMimeType: null,
      });
    },
  );

  it("does not query derivatives for photos the browser draws itself", async () => {
    const { getPublicShareFilePreview } = await import("./public-file-preview");

    await expect(
      getPublicShareFilePreview({
        ...videoFile,
        name: "photo.jpg",
        mimeType: "image/jpeg",
        viewerKind: "image",
      }),
    ).resolves.toBeNull();
    expect(mocks.findDerivative).not.toHaveBeenCalled();
  });

  it("offers a RAW photo's saved JPEG", async () => {
    mocks.findDerivative.mockResolvedValue(
      makeDerivative({
        kind: "photo",
        profile: "photo-jpeg",
        mimeType: "image/jpeg",
      }),
    );
    const { getPublicShareFilePreview } = await import("./public-file-preview");

    await expect(
      getPublicShareFilePreview({
        ...videoFile,
        name: "DSC_0001.NEF",
        mimeType: "application/octet-stream",
        viewerKind: "image",
      }),
    ).resolves.toEqual({ safeInlineMimeType: "image/jpeg" });
    expect(mocks.findDerivative).toHaveBeenCalledWith(
      videoFile.id,
      "photo",
      "photo-jpeg",
    );
  });

  describe("a shared RAW photo with no JPEG yet", () => {
    const rawFile = {
      ...videoFile,
      name: "DSC_0001.NEF",
      mimeType: "application/octet-stream",
      viewerKind: "image" as const,
    };

    it.each([
      ["never made", null],
      ["made before its file went missing", "ready"],
    ])("starts making it when it was %s", async (_label, status) => {
      mocks.findDerivative.mockResolvedValue(status ? { status } : null);
      const { getPublicShareFilePreview } =
        await import("./public-file-preview");

      await expect(getPublicShareFilePreview(rawFile)).resolves.toEqual({
        safeInlineMimeType: null,
        previewComing: true,
      });
      expect(mocks.scheduleDerivativeGenerate).toHaveBeenCalledWith(
        expect.objectContaining({ fileId: rawFile.id, kind: "photo" }),
      );
    });

    it("waits for one already being made", async () => {
      mocks.findDerivative.mockResolvedValue({ status: "processing" });
      const { getPublicShareFilePreview } =
        await import("./public-file-preview");

      await expect(getPublicShareFilePreview(rawFile)).resolves.toEqual({
        safeInlineMimeType: null,
        previewComing: true,
      });
      expect(mocks.scheduleDerivativeGenerate).not.toHaveBeenCalled();
    });

    it("says none is coming when making it failed", async () => {
      mocks.findDerivative.mockResolvedValue({ status: "failed" });
      const { getPublicShareFilePreview } =
        await import("./public-file-preview");

      await expect(getPublicShareFilePreview(rawFile)).resolves.toEqual({
        safeInlineMimeType: null,
        previewComing: false,
      });
      expect(mocks.scheduleDerivativeGenerate).not.toHaveBeenCalled();
    });
  });
});
