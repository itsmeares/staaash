import os from "node:os";
import path from "node:path";
import { access, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";

import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vite-plus/test";
import type { BackgroundJobRecord } from "@staaash/db/jobs";

const mocks = vi.hoisted(() => ({
  buildDerivativeStorageKey: vi.fn(),
  getFfmpegHealth: vi.fn(),
  getPrisma: vi.fn(),
  isStreamCopyCompatible: vi.fn(),
  settleDerivativeIfOwned: vi.fn(),
  markDerivativeReady: vi.fn(),
  runFfmpegThumbnail: vi.fn(),
  runFfmpegPhoto: vi.fn(),
  getLibrawVersion: vi.fn(),
  withRawPicture: vi.fn(),
  runFfmpegCardPicture: vi.fn(),
  canDecodePicture: vi.fn(),
  readCardPictureInThread: vi.fn(),
  runFfmpegStreamCopy: vi.fn(),
  runFfmpegTranscode: vi.fn(),
  runFfprobe: vi.fn(),
  upsertDerivativeQueued: vi.fn(),
  findStorageMutationByIdempotencyKey: vi.fn(),
  findBlockingStorageMutationForEntity: vi.fn(),
  runWorkerStorageMutation: vi.fn(),
}));

vi.mock("@staaash/db/client", () => ({
  getPrisma: mocks.getPrisma,
}));

vi.mock("@staaash/db/media-derivatives", async () => ({
  DERIVATIVE_KIND_PHOTO: "photo",
  DERIVATIVE_KIND_PREVIEW: "preview",
  DERIVATIVE_KIND_THUMBNAIL: "thumbnail",
  DERIVATIVE_PROFILE_OF: {
    photo: "photo-jpeg",
    preview: "preview-1080p",
    thumbnail: "thumb-480",
  },
  canHaveThumbnail: (await import("@staaash/config/media-types"))
    .canHaveThumbnail,
  DERIVATIVE_STATUS_FAILED: "failed",
  DERIVATIVE_STATUS_PROCESSING: "processing",
  DERIVATIVE_STATUS_STALE: "stale",
  DERIVATIVE_STATUS_READY: "ready",
  isDerivativeKindEnabled: (
    await vi.importActual<typeof import("@staaash/db/media-derivatives")>(
      "@staaash/db/media-derivatives",
    )
  ).isDerivativeKindEnabled,
  buildDerivativeStorageKey: mocks.buildDerivativeStorageKey,
  settleDerivativeIfOwned: mocks.settleDerivativeIfOwned,
  markDerivativeReady: mocks.markDerivativeReady,
  upsertDerivativeQueued: mocks.upsertDerivativeQueued,
}));

vi.mock("@staaash/db/storage-mutations", () => ({
  findBlockingStorageMutationForEntity:
    mocks.findBlockingStorageMutationForEntity,
  findStorageMutationByIdempotencyKey:
    mocks.findStorageMutationByIdempotencyKey,
}));

vi.mock("../ffmpeg.js", async (importOriginal) => ({
  findTileGrid: (await importOriginal<typeof import("../ffmpeg.js")>())
    .findTileGrid,
  getFfmpegHealth: mocks.getFfmpegHealth,
  isStreamCopyCompatible: mocks.isStreamCopyCompatible,
  runFfmpegThumbnail: mocks.runFfmpegThumbnail,
  runFfmpegPhoto: mocks.runFfmpegPhoto,
  runFfmpegCardPicture: mocks.runFfmpegCardPicture,
  canDecodePicture: mocks.canDecodePicture,
  runFfmpegStreamCopy: mocks.runFfmpegStreamCopy,
  runFfmpegTranscode: mocks.runFfmpegTranscode,
  runFfprobe: mocks.runFfprobe,
}));

vi.mock("../raw.js", async (importOriginal) => ({
  RawUnreadableError: (await importOriginal<typeof import("../raw.js")>())
    .RawUnreadableError,
  getLibrawVersion: mocks.getLibrawVersion,
  withRawPicture: mocks.withRawPicture,
}));

// The drawing thread loads a built file; the handler only sees its answer.
vi.mock("../model-picture-thread.js", async (importOriginal) => ({
  CardPictureError: (
    await importOriginal<typeof import("../model-picture-thread.js")>()
  ).CardPictureError,
  readCardPictureInThread: mocks.readCardPictureInThread,
}));

vi.mock("../durable-storage-mutation.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../durable-storage-mutation.js")>()),
  runWorkerStorageMutation: mocks.runWorkerStorageMutation,
  StorageMutationOwnedError: class StorageMutationOwnedError extends Error {},
}));

const { handleMediaDerivativeGenerate } = await import("./media-derivative.js");

const fixedNow = new Date("2026-05-31T12:00:00.000Z");

const createJob = (): BackgroundJobRecord => ({
  id: "job-1",
  kind: "media.derivative.generate",
  status: "running",
  payloadJson: {
    fileId: "file-1",
    kind: "preview",
    profile: "preview-1080p",
    reason: "share-created",
  },
  dedupeKey: "media.derivative.generate:file-1:preview:preview-1080p",
  runAt: fixedNow,
  lockedAt: null,
  lockedBy: null,
  attemptCount: 1,
  maxAttempts: 5,
  lastError: null,
  createdAt: fixedNow,
  updatedAt: fixedNow,
});

describe("media derivative handler", () => {
  let tempRoot: string | null = null;

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getFfmpegHealth.mockReturnValue({
      available: true,
      ffmpegVersion: "7.1",
      ffprobeVersion: "7.1",
      lastProbeError: null,
    });
    mocks.buildDerivativeStorageKey.mockReturnValue(
      "derivatives/owner-1/file-1/preview-1080p.mp4",
    );
    mocks.isStreamCopyCompatible.mockReturnValue(false);
    mocks.getLibrawVersion.mockReturnValue("0.22.2");
    mocks.withRawPicture.mockImplementation(
      async (
        _input: string,
        _tmpRoot: string,
        _signal: AbortSignal,
        use: (picture: string) => Promise<unknown>,
      ) => use("/tmp/raw/read-1/source.nef.thumb.jpg"),
    );
    mocks.upsertDerivativeQueued.mockResolvedValue({
      id: "derivative-1",
      status: "queued",
    });
    mocks.findStorageMutationByIdempotencyKey.mockResolvedValue(null);
    mocks.findBlockingStorageMutationForEntity.mockResolvedValue(null);
    mocks.runWorkerStorageMutation.mockResolvedValue({ id: "mutation-1" });
    mocks.markDerivativeReady.mockResolvedValue({
      id: "derivative-1",
      status: "ready",
    });
  });

  afterEach(async () => {
    if (tempRoot) {
      await rm(tempRoot, { recursive: true, force: true });
      tempRoot = null;
    }
  });

  it("stores dimensions from the generated output instead of the source", async () => {
    tempRoot = await mkdtemp(
      path.join(os.tmpdir(), "staaash-media-derivative-"),
    );
    const filesRoot = path.join(tempRoot, "files");
    const tmpRoot = path.join(filesRoot, "tmp");
    const sourcePath = path.join(filesRoot, "files", "owner-1", "clip.mov");
    const existingDerivativePath = path.join(
      filesRoot,
      "derivatives",
      "owner-1",
      "file-1",
      "preview-1080p.mp4",
    );
    await mkdir(path.dirname(sourcePath), { recursive: true });
    await writeFile(sourcePath, "source", "utf8");
    await mkdir(path.dirname(existingDerivativePath), { recursive: true });
    await writeFile(existingDerivativePath, "old-output", "utf8");

    const client = {
      systemSettings: {
        findUnique: vi.fn(async () => ({
          mediaThumbnailsEnabled: true,
          mediaPreviewEnabled: true,
          mediaPreviewThresholdBytes: 1n,
          mediaPreviewMaxHeight: 720,
          mediaPreviewCrf: 22,
        })),
      },
      file: {
        findUnique: vi.fn(async () => ({
          id: "file-1",
          ownerUserId: "owner-1",
          mimeType: "video/quicktime",
          sizeBytes: 10_000n,
          storageKey: "files/owner-1/clip.mov",
          deletedAt: null,
        })),
      },
      mediaDerivative: {
        update: vi.fn(async () => ({
          id: "derivative-1",
          status: "processing",
        })),
        findUnique: vi.fn(async () => ({
          id: "derivative-1",
          status: "processing",
        })),
      },
    };
    mocks.getPrisma.mockReturnValue(client);

    mocks.runFfprobe.mockImplementation(async (inputPath: string) => {
      if (inputPath.endsWith("derivative-1.mp4.tmp")) {
        return {
          streams: [
            {
              codec_type: "video",
              codec_name: "h264",
              width: 1280,
              height: 720,
            },
            { codec_type: "audio", codec_name: "aac" },
          ],
          format: { duration: "12.5" },
        };
      }

      return {
        streams: [
          {
            codec_type: "video",
            codec_name: "hevc",
            width: 3840,
            height: 2160,
          },
        ],
        format: { duration: "12.5" },
      };
    });

    mocks.runFfmpegTranscode.mockImplementation(
      async (_inputPath: string, outputPath: string) => {
        await mkdir(path.dirname(outputPath), { recursive: true });
        await writeFile(outputPath, "output", "utf8");
      },
    );

    await expect(
      handleMediaDerivativeGenerate(createJob(), {
        filesRoot,
        tmpRoot,
        heartbeatPath: path.join(tmpRoot, "worker-heartbeat.json"),
        pendingDeleteRoot: path.join(tmpRoot, "pending-delete"),
        uploadStagingTtlMs: 1,
      }),
    ).resolves.toBeUndefined();

    expect(mocks.runFfprobe).toHaveBeenCalledWith(
      sourcePath,
      expect.any(AbortSignal),
    );
    expect(mocks.runFfprobe).toHaveBeenCalledWith(
      path.join(tmpRoot, "derivatives", "derivative-1.mp4.tmp"),
      expect.any(AbortSignal),
    );
    expect(mocks.runWorkerStorageMutation).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "derivative_publish",
        metadataOperations: [
          expect.objectContaining({
            entityId: "derivative-1",
            data: expect.objectContaining({
              mimeType: "video/mp4",
              width: 1280,
              height: 720,
              durationSeconds: 12.5,
              videoCodec: "h264",
              audioCodec: "aac",
            }),
          }),
        ],
        steps: expect.arrayContaining([
          expect.objectContaining({
            targetKey:
              "tmp/incoming/derivative-publish-derivative-1-job-1/preview-1080p.mp4",
          }),
          expect.objectContaining({
            targetKey:
              "tmp/backup/derivative-publish-derivative-1-job-1/preview-1080p.mp4",
          }),
        ]),
      }),
    );
  });

  it("finishes a poster job queued by an older release without making a file", async () => {
    mocks.getFfmpegHealth.mockReturnValue({ available: false });
    const posterJob = createJob();
    posterJob.payloadJson = {
      fileId: "file-1",
      kind: "poster",
      profile: "social-jpeg",
      reason: "share-created",
    };

    await expect(
      handleMediaDerivativeGenerate(posterJob, {
        filesRoot: "/unused",
        tmpRoot: "/unused/tmp",
        heartbeatPath: "/unused/tmp/worker-heartbeat.json",
        pendingDeleteRoot: "/unused/tmp/pending-delete",
        uploadStagingTtlMs: 1,
      }),
    ).resolves.toBeUndefined();

    expect(mocks.getPrisma).not.toHaveBeenCalled();
    expect(mocks.upsertDerivativeQueued).not.toHaveBeenCalled();
    expect(mocks.runWorkerStorageMutation).not.toHaveBeenCalled();
  });

  const thumbnailSetup = async (
    mimeType: string,
    name = "photo",
    switches: Partial<{
      mediaThumbnailsEnabled: boolean;
      mediaPreviewEnabled: boolean;
    }> = {},
  ) => {
    tempRoot = await mkdtemp(path.join(os.tmpdir(), "staaash-media-thumb-"));
    const filesRoot = path.join(tempRoot, "files");
    const tmpRoot = path.join(filesRoot, "tmp");
    const sourcePath = path.join(filesRoot, "files", "owner-1", name);
    await mkdir(path.dirname(sourcePath), { recursive: true });
    await writeFile(sourcePath, "source", "utf8");
    mocks.buildDerivativeStorageKey.mockReturnValue(
      "derivatives/owner-1/file-1/thumb-480.jpg",
    );
    mocks.upsertDerivativeQueued.mockResolvedValue({
      id: "thumb-derivative-1",
      status: "queued",
    });
    mocks.getPrisma.mockReturnValue({
      systemSettings: {
        findUnique: vi.fn(async () => ({
          mediaThumbnailsEnabled: true,
          mediaPreviewEnabled: true,
          mediaPreviewThresholdBytes: 367_001_600n,
          mediaPreviewMaxHeight: 720,
          mediaPreviewCrf: 22,
          ...switches,
        })),
      },
      file: {
        findUnique: vi.fn(async () => ({
          id: "file-1",
          ownerUserId: "owner-1",
          mimeType,
          sizeBytes: 2_000n,
          storageKey: `files/owner-1/${name}`,
          deletedAt: null,
        })),
      },
      mediaDerivative: {
        update: vi.fn(async () => ({
          id: "thumb-derivative-1",
          status: "processing",
        })),
        findUnique: vi.fn(async () => ({
          id: "thumb-derivative-1",
          status: "processing",
        })),
      },
    });
    mocks.runFfprobe.mockResolvedValue({
      streams: [
        { codec_type: "video", codec_name: "mjpeg", width: 480, height: 320 },
      ],
      format: {},
    });
    mocks.runFfmpegThumbnail.mockImplementation(
      async (_inputPath: string, outputPath: string) => {
        await mkdir(path.dirname(outputPath), { recursive: true });
        await writeFile(outputPath, "thumb", "utf8");
      },
    );
    mocks.runFfmpegCardPicture.mockImplementation(
      async (_picture: Uint8Array, outputPath: string) => {
        await mkdir(path.dirname(outputPath), { recursive: true });
        await writeFile(outputPath, "thumb", "utf8");
      },
    );
    const job = createJob();
    job.payloadJson = {
      fileId: "file-1",
      kind: "thumbnail",
      profile: "thumb-480",
      reason: "upload",
    };
    const storagePaths = {
      filesRoot,
      tmpRoot,
      heartbeatPath: path.join(tmpRoot, "worker-heartbeat.json"),
      pendingDeleteRoot: path.join(tmpRoot, "pending-delete"),
      uploadStagingTtlMs: 1,
    };
    return { job, storagePaths, sourcePath, tmpRoot };
  };

  it("keeps a recovered publication ready when its job runs again", async () => {
    const { job, storagePaths } = await thumbnailSetup("image/jpeg");
    mocks.findStorageMutationByIdempotencyKey.mockResolvedValue({
      id: "recovered-publication",
      status: "succeeded",
    });
    await handleMediaDerivativeGenerate(job, storagePaths);
    expect(mocks.upsertDerivativeQueued).not.toHaveBeenCalled();
    expect(mocks.runFfprobe).not.toHaveBeenCalled();
  });

  it("leaves an unfinished publication to recovery before changing its metadata", async () => {
    const { job, storagePaths } = await thumbnailSetup("image/jpeg");
    mocks.findStorageMutationByIdempotencyKey.mockResolvedValue({
      id: "pending-publication",
      status: "applying",
    });
    const { StorageMutationOwnedError } =
      await import("../durable-storage-mutation.js");
    await expect(
      handleMediaDerivativeGenerate(job, storagePaths),
    ).rejects.toBeInstanceOf(StorageMutationOwnedError);
    expect(mocks.upsertDerivativeQueued).not.toHaveBeenCalled();
    expect(mocks.runFfprobe).not.toHaveBeenCalled();
  });

  it.each([
    ["image/jpeg", "photo.jpg"],
    ["application/octet-stream", "photo.HEIC"],
    ["", "photo.heif"],
  ])("publishes %s thumbnails through the journal", async (mimeType, name) => {
    const { job, storagePaths, sourcePath, tmpRoot } = await thumbnailSetup(
      mimeType!,
      name,
    );

    await expect(
      handleMediaDerivativeGenerate(job, storagePaths),
    ).resolves.toBeUndefined();

    expect(mocks.runFfmpegThumbnail).toHaveBeenCalledWith(
      sourcePath,
      path.join(tmpRoot, "derivatives", "thumb-derivative-1.jpg.tmp"),
      false,
      expect.any(AbortSignal),
      null,
    );
    expect(mocks.runWorkerStorageMutation).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "derivative_publish",
        metadataOperations: [
          expect.objectContaining({
            data: expect.objectContaining({
              storageKey: "derivatives/owner-1/file-1/thumb-480.jpg",
              mimeType: "image/jpeg",
              width: 480,
              height: 320,
            }),
          }),
        ],
      }),
    );
  });

  const photoSetup: typeof thumbnailSetup = async (...args) => {
    const setup = await thumbnailSetup(...args);
    setup.job.payloadJson = {
      fileId: "file-1",
      kind: "photo",
      profile: "photo-jpeg",
      reason: "upload",
    };
    mocks.runFfmpegPhoto.mockImplementation(
      async (_inputPath: string, outputPath: string) => {
        await mkdir(path.dirname(outputPath), { recursive: true });
        await writeFile(outputPath, "photo", "utf8");
      },
    );
    mocks.runFfprobe.mockResolvedValue({
      streams: [
        { codec_type: "video", codec_name: "mjpeg", width: 4032, height: 3024 },
      ],
      format: {},
    });
    return setup;
  };

  it("draws a HEIC photo's preview from the original", async () => {
    const { job, storagePaths, sourcePath, tmpRoot } = await photoSetup(
      "image/heic",
      "IMG_0001.HEIC",
    );

    await handleMediaDerivativeGenerate(job, storagePaths);

    expect(mocks.runFfmpegPhoto).toHaveBeenCalledWith(
      sourcePath,
      path.join(tmpRoot, "derivatives", "thumb-derivative-1.jpg.tmp"),
      expect.any(AbortSignal),
    );
    expect(mocks.withRawPicture).not.toHaveBeenCalled();
    expect(mocks.runWorkerStorageMutation).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "derivative_publish",
        metadataOperations: [
          expect.objectContaining({
            data: expect.objectContaining({
              mimeType: "image/jpeg",
              width: 4032,
              height: 3024,
              durationSeconds: null,
              videoCodec: null,
              audioCodec: null,
            }),
          }),
        ],
      }),
    );
  });

  it("reads a RAW photo through LibRaw for its preview and thumbnail", async () => {
    for (const setup of [photoSetup, thumbnailSetup]) {
      vi.clearAllMocks();
      mocks.getLibrawVersion.mockReturnValue("0.22.2");
      mocks.withRawPicture.mockImplementation(
        async (
          _input: string,
          _tmpRoot: string,
          _signal: AbortSignal,
          use: (picture: string) => Promise<unknown>,
        ) => use("/tmp/raw/read-1/source.nef.thumb.jpg"),
      );
      mocks.findStorageMutationByIdempotencyKey.mockResolvedValue(null);
      mocks.findBlockingStorageMutationForEntity.mockResolvedValue(null);
      mocks.runWorkerStorageMutation.mockResolvedValue({ id: "mutation-1" });
      const { job, storagePaths, sourcePath, tmpRoot } = await setup(
        "application/octet-stream",
        "DSC_0001.NEF",
      );

      await handleMediaDerivativeGenerate(job, storagePaths);

      expect(mocks.withRawPicture).toHaveBeenCalledWith(
        sourcePath,
        tmpRoot,
        expect.any(AbortSignal),
        expect.any(Function),
      );
      const draw =
        setup === photoSetup ? mocks.runFfmpegPhoto : mocks.runFfmpegThumbnail;
      expect(draw).toHaveBeenCalledWith(
        "/tmp/raw/read-1/source.nef.thumb.jpg",
        expect.any(String),
        ...(setup === photoSetup
          ? [expect.any(AbortSignal)]
          : [false, expect.any(AbortSignal), null]),
      );
      expect(mocks.runWorkerStorageMutation).toHaveBeenCalled();
      await rm(tempRoot!, { recursive: true, force: true });
      tempRoot = null;
    }
  });

  it("draws a tiled HEIC photo's thumbnail from the whole grid", async () => {
    const { job, storagePaths, sourcePath } = await thumbnailSetup(
      "image/heic",
      "IMG_0001.HEIC",
    );
    mocks.runFfprobe.mockResolvedValue({
      streams: [{ codec_type: "video", codec_name: "hevc" }],
      format: {},
      stream_groups: [{ index: 0, type: "Tile Grid" }],
    });

    await handleMediaDerivativeGenerate(job, storagePaths);

    expect(mocks.runFfmpegThumbnail).toHaveBeenCalledWith(
      sourcePath,
      expect.any(String),
      false,
      expect.any(AbortSignal),
      0,
    );
  });

  it("settles a RAW photo LibRaw cannot read once, without retrying", async () => {
    const { RawUnreadableError } = await import("../raw.js");
    mocks.getLibrawVersion.mockReturnValue("0.22.2");
    mocks.withRawPicture.mockRejectedValue(
      new RawUnreadableError("LibRaw cannot read this RAW file."),
    );
    const { job, storagePaths } = await photoSetup(
      "application/octet-stream",
      "DSC00001.ARW",
    );

    await expect(
      handleMediaDerivativeGenerate(job, storagePaths),
    ).resolves.toBeUndefined();

    expect(mocks.settleDerivativeIfOwned).toHaveBeenCalledWith(
      "thumb-derivative-1",
      job.id,
      { status: "failed", error: "LibRaw cannot read this RAW file." },
    );
    expect(mocks.runWorkerStorageMutation).not.toHaveBeenCalled();
  });

  it("fails a RAW photo's job when LibRaw is missing, before any work", async () => {
    mocks.getLibrawVersion.mockReturnValue(null);
    const { job, storagePaths } = await photoSetup(
      "image/x-sony-arw",
      "DSC00001.ARW",
    );

    await expect(
      handleMediaDerivativeGenerate(job, storagePaths),
    ).rejects.toThrow("LibRaw not found");
    expect(mocks.upsertDerivativeQueued).not.toHaveBeenCalled();
  });

  it("makes photo previews with thumbnails off, and only for those photos", async () => {
    const off = { mediaThumbnailsEnabled: false, mediaPreviewEnabled: false };
    const tiff = await photoSetup("image/tiff", "scan.tif", off);
    await handleMediaDerivativeGenerate(tiff.job, tiff.storagePaths);
    expect(mocks.runFfmpegPhoto).toHaveBeenCalledTimes(1);

    await rm(tempRoot!, { recursive: true, force: true });
    const jpeg = await photoSetup("image/jpeg", "photo.jpg");
    await handleMediaDerivativeGenerate(jpeg.job, jpeg.storagePaths);
    expect(mocks.runFfmpegPhoto).toHaveBeenCalledTimes(1);
  });

  it("makes thumbnails while smaller video copies are off", async () => {
    const { job, storagePaths } = await thumbnailSetup("image/jpeg", "photo", {
      mediaPreviewEnabled: false,
    });

    await handleMediaDerivativeGenerate(job, storagePaths);

    expect(mocks.runFfmpegThumbnail).toHaveBeenCalled();
  });

  it("skips a queued thumbnail once thumbnails are turned off", async () => {
    const { job, storagePaths } = await thumbnailSetup("image/jpeg", "photo", {
      mediaThumbnailsEnabled: false,
    });

    await expect(
      handleMediaDerivativeGenerate(job, storagePaths),
    ).resolves.toBeUndefined();

    expect(mocks.upsertDerivativeQueued).not.toHaveBeenCalled();
    expect(mocks.runFfmpegThumbnail).not.toHaveBeenCalled();
  });

  it("skips a queued video copy once video copies are turned off", async () => {
    const fileLookup = vi.fn();
    mocks.getPrisma.mockReturnValue({
      systemSettings: {
        findUnique: vi.fn(async () => ({
          mediaThumbnailsEnabled: true,
          mediaPreviewEnabled: false,
          mediaPreviewThresholdBytes: 0n,
          mediaPreviewMaxHeight: 720,
          mediaPreviewCrf: 22,
        })),
      },
      file: { findUnique: fileLookup },
    });

    await expect(
      handleMediaDerivativeGenerate(createJob(), {
        filesRoot: "/unused",
        tmpRoot: "/unused/tmp",
        heartbeatPath: "/unused/tmp/worker-heartbeat.json",
        pendingDeleteRoot: "/unused/tmp/pending-delete",
        uploadStagingTtlMs: 1,
      }),
    ).resolves.toBeUndefined();

    expect(fileLookup).not.toHaveBeenCalled();
    expect(mocks.upsertDerivativeQueued).not.toHaveBeenCalled();
  });

  it.each([
    ["first-view", "none", false],
    ["unplayable", "none", true],
    ["unplayable", "stale", true],
    // Another job made the copy after the viewer asked.
    ["unplayable", "ready", false],
  ])(
    "copies a small video for a %s request when the copy is %s: %s",
    async (reason, existing, copies) => {
      mocks.getPrisma.mockReturnValue({
        mediaDerivative: {
          findUnique: vi.fn(async () =>
            existing === "none" ? null : { status: existing },
          ),
        },
        systemSettings: {
          findUnique: vi.fn(async () => ({
            mediaThumbnailsEnabled: true,
            mediaPreviewEnabled: true,
            mediaPreviewThresholdBytes: 367_001_600n,
            mediaPreviewMaxHeight: 1080,
            mediaPreviewCrf: 22,
          })),
        },
        file: {
          findUnique: vi.fn(async () => ({
            id: "file-1",
            ownerUserId: "owner-1",
            mimeType: "video/quicktime",
            sizeBytes: 9_000_000n,
            storageKey: "files/owner-1/clip.mov",
            deletedAt: null,
          })),
        },
      });
      // An earlier run already published, so a run that gets past the size
      // rule stops there.
      mocks.findStorageMutationByIdempotencyKey.mockResolvedValue({
        id: "publication-1",
        status: "succeeded",
      });
      const job = createJob();
      job.payloadJson = { ...(job.payloadJson as object), reason };

      await handleMediaDerivativeGenerate(job, {
        filesRoot: "/unused",
        tmpRoot: "/unused/tmp",
        heartbeatPath: "/unused/tmp/worker-heartbeat.json",
        pendingDeleteRoot: "/unused/tmp/pending-delete",
        uploadStagingTtlMs: 1,
      });

      expect(mocks.findStorageMutationByIdempotencyKey.mock.calls.length).toBe(
        copies ? 1 : 0,
      );
    },
  );

  it("makes a music file's thumbnail from its album art", async () => {
    const { job, storagePaths, sourcePath } =
      await thumbnailSetup("audio/mpeg");
    mocks.runFfprobe.mockResolvedValue({
      streams: [
        { codec_type: "audio", codec_name: "mp3" },
        { codec_type: "video", codec_name: "mjpeg", width: 480, height: 480 },
      ],
      format: {},
    });

    await handleMediaDerivativeGenerate(job, storagePaths);

    expect(mocks.runFfmpegThumbnail).toHaveBeenCalledWith(
      sourcePath,
      expect.any(String),
      false,
      expect.any(AbortSignal),
      null,
    );
  });

  it("settles a music file without album art once, without retrying", async () => {
    const { job, storagePaths } = await thumbnailSetup("audio/mpeg");
    mocks.runFfprobe.mockResolvedValue({
      streams: [{ codec_type: "audio", codec_name: "mp3" }],
      format: {},
    });

    await expect(
      handleMediaDerivativeGenerate(job, storagePaths),
    ).resolves.toBeUndefined();

    expect(mocks.runFfmpegThumbnail).not.toHaveBeenCalled();
    expect(mocks.settleDerivativeIfOwned).toHaveBeenCalledWith(
      "thumb-derivative-1",
      job.id,
      expect.objectContaining({ status: "failed" }),
    );
  });

  it.each([
    ["model/stl", "bracket.STL"],
    ["application/octet-stream", "plate.3mf"],
    ["text/x-gcode", "benchy.gcode"],
  ])(
    "makes a %s card picture without probing the source",
    async (mimeType, name) => {
      const { job, storagePaths, sourcePath, tmpRoot } = await thumbnailSetup(
        mimeType!,
        name,
      );
      const picture = { bytes: new Uint8Array([1, 2, 3]), type: "image/png" };
      mocks.readCardPictureInThread.mockResolvedValue(picture);

      await handleMediaDerivativeGenerate(job, storagePaths);

      expect(mocks.readCardPictureInThread).toHaveBeenCalledWith(
        sourcePath,
        `files/owner-1/${name}`,
        expect.any(AbortSignal),
      );
      expect(mocks.runFfmpegCardPicture).toHaveBeenCalledWith(
        picture.bytes,
        path.join(tmpRoot, "derivatives", "thumb-derivative-1.jpg.tmp"),
        "e9e7e4",
        expect.any(AbortSignal),
      );
      expect(mocks.runFfprobe).not.toHaveBeenCalledWith(
        sourcePath,
        expect.anything(),
      );
      expect(mocks.runWorkerStorageMutation).toHaveBeenCalledWith(
        expect.objectContaining({ kind: "derivative_publish" }),
      );
    },
  );

  it.each([
    "No picture in this file.",
    "Drawing this model took longer than 30 seconds.",
  ])("settles %j once, without retrying", async (error) => {
    const { job, storagePaths } = await thumbnailSetup("model/stl", "big.stl");
    const { CardPictureError } = await import("../model-picture-thread.js");
    mocks.readCardPictureInThread.mockRejectedValue(
      new CardPictureError(error),
    );

    await expect(
      handleMediaDerivativeGenerate(job, storagePaths),
    ).resolves.toBeUndefined();

    expect(mocks.runFfmpegCardPicture).not.toHaveBeenCalled();
    expect(mocks.settleDerivativeIfOwned).toHaveBeenCalledWith(
      "thumb-derivative-1",
      job.id,
      { status: "failed", error },
    );
  });

  it("settles a picture FFmpeg cannot decode once, without retrying", async () => {
    const { job, storagePaths } = await thumbnailSetup(
      "text/x-gcode",
      "part.gcode",
    );
    mocks.readCardPictureInThread.mockResolvedValue({
      bytes: new Uint8Array([1, 2, 3]),
      type: "image/png",
    });
    mocks.runFfmpegCardPicture.mockRejectedValue(
      new Error("ffmpeg exited with code 1."),
    );
    mocks.canDecodePicture.mockResolvedValue(false);

    await expect(
      handleMediaDerivativeGenerate(job, storagePaths),
    ).resolves.toBeUndefined();

    expect(mocks.settleDerivativeIfOwned).toHaveBeenCalledWith(
      "thumb-derivative-1",
      job.id,
      { status: "failed", error: "The picture in this file can't be read." },
    );
  });

  it("retries a picture FFmpeg can decode when writing it fails", async () => {
    const { job, storagePaths } = await thumbnailSetup(
      "text/x-gcode",
      "part.gcode",
    );
    mocks.readCardPictureInThread.mockResolvedValue({
      bytes: new Uint8Array([1, 2, 3]),
      type: "image/png",
    });
    mocks.runFfmpegCardPicture.mockRejectedValue(
      new Error("ffmpeg exited with code 1."),
    );
    mocks.canDecodePicture.mockResolvedValue(true);

    await expect(
      handleMediaDerivativeGenerate(job, storagePaths),
    ).rejects.toThrow("ffmpeg exited with code 1.");
  });

  it("retries a card picture that timed out, without judging the picture", async () => {
    const { job, storagePaths } = await thumbnailSetup(
      "text/x-gcode",
      "part.gcode",
    );
    mocks.readCardPictureInThread.mockResolvedValue({
      bytes: new Uint8Array([1, 2, 3]),
      type: "image/png",
    });
    mocks.runFfmpegCardPicture.mockRejectedValue(
      new DOMException("ffmpeg timed out.", "TimeoutError"),
    );

    await expect(
      handleMediaDerivativeGenerate(job, storagePaths),
    ).rejects.toThrow("timed out");
    expect(mocks.canDecodePicture).not.toHaveBeenCalled();
  });

  it("skips thumbnails for files that cannot have one", async () => {
    const { job, storagePaths } = await thumbnailSetup("image/svg+xml");

    await expect(
      handleMediaDerivativeGenerate(job, storagePaths),
    ).resolves.toBeUndefined();

    expect(mocks.upsertDerivativeQueued).not.toHaveBeenCalled();
    expect(mocks.runFfmpegThumbnail).not.toHaveBeenCalled();
  });

  it("discards only unowned output when publication is cancelled before admission", async () => {
    const { StorageAdmissionCancelledError } =
      await import("@staaash/db/storage-transactions");
    const { job, storagePaths } = await thumbnailSetup("image/jpeg");
    mocks.runWorkerStorageMutation.mockRejectedValueOnce(
      new StorageAdmissionCancelledError(),
    );
    await expect(
      handleMediaDerivativeGenerate(job, storagePaths),
    ).resolves.toBeUndefined();
    await expect(
      access(
        path.join(
          storagePaths.tmpRoot,
          "derivatives",
          "thumb-derivative-1.jpg.tmp",
        ),
      ),
    ).rejects.toThrow();
    expect(mocks.settleDerivativeIfOwned).toHaveBeenCalledWith(
      "thumb-derivative-1",
      job.id,
      { status: "stale" },
    );
  });

  it("keeps generated bytes after the journal takes ownership", async () => {
    const { StorageMutationOwnedError } =
      await import("../durable-storage-mutation.js");
    const { job, storagePaths } = await thumbnailSetup("image/jpeg");
    mocks.runWorkerStorageMutation.mockRejectedValueOnce(
      new StorageMutationOwnedError("publish"),
    );
    await expect(
      handleMediaDerivativeGenerate(job, storagePaths),
    ).rejects.toBeInstanceOf(StorageMutationOwnedError);
    await expect(
      access(
        path.join(
          storagePaths.tmpRoot,
          "derivatives",
          "thumb-derivative-1.jpg.tmp",
        ),
      ),
    ).resolves.toBeUndefined();
    expect(mocks.settleDerivativeIfOwned).not.toHaveBeenCalled();
  });

  it("cancels a probe without starting an encoder or publishing output", async () => {
    const { job, storagePaths } = await thumbnailSetup("image/jpeg");
    const cancel = new AbortController();
    mocks.runFfprobe.mockImplementation(async (_input, signal: AbortSignal) => {
      cancel.abort();
      expect(signal.aborted).toBe(true);
      signal.throwIfAborted();
    });
    await handleMediaDerivativeGenerate(job, storagePaths, {
      signal: cancel.signal,
      workerId: "worker-1",
      storagePaths,
      emitEvent: vi.fn(async () => undefined),
      updateProgress: vi.fn(async () => undefined),
    });
    expect(mocks.runFfmpegThumbnail).not.toHaveBeenCalled();
    expect(mocks.runWorkerStorageMutation).not.toHaveBeenCalled();
    expect(mocks.settleDerivativeIfOwned).toHaveBeenCalledWith(
      "thumb-derivative-1",
      job.id,
      { status: "stale" },
    );
  });

  it("settles the derivative as stale when the job is cancelled mid-encode", async () => {
    tempRoot = await mkdtemp(path.join(os.tmpdir(), "staaash-media-cancel-"));
    const filesRoot = path.join(tempRoot, "files");
    const tmpRoot = path.join(filesRoot, "tmp");
    const sourcePath = path.join(filesRoot, "files", "owner-1", "clip.mov");
    await mkdir(path.dirname(sourcePath), { recursive: true });
    await writeFile(sourcePath, "source", "utf8");

    mocks.getPrisma.mockReturnValue({
      systemSettings: { findUnique: vi.fn(async () => null) },
      file: {
        findUnique: vi.fn(async () => ({
          id: "file-1",
          ownerUserId: "owner-1",
          mimeType: "video/quicktime",
          sizeBytes: 500_000_000n,
          storageKey: "files/owner-1/clip.mov",
          deletedAt: null,
        })),
      },
      mediaDerivative: {
        update: vi.fn(async () => ({
          id: "derivative-1",
          status: "processing",
        })),
        findUnique: vi.fn(async () => ({
          id: "derivative-1",
          status: "processing",
        })),
      },
    });
    mocks.runFfprobe.mockResolvedValue({
      streams: [{ codec_type: "video", codec_name: "mpeg4", height: 720 }],
      format: {},
    });

    const cancel = new AbortController();
    mocks.runFfmpegTranscode.mockImplementation(async () => {
      cancel.abort();
      throw new Error("ffmpeg aborted");
    });

    const storagePaths = {
      filesRoot,
      tmpRoot,
      heartbeatPath: path.join(tmpRoot, "worker-heartbeat.json"),
      pendingDeleteRoot: path.join(tmpRoot, "pending-delete"),
      uploadStagingTtlMs: 1,
    };
    await expect(
      handleMediaDerivativeGenerate(createJob(), storagePaths, {
        signal: cancel.signal,
        workerId: "worker-1",
        storagePaths,
        emitEvent: vi.fn(async () => undefined),
        updateProgress: vi.fn(async () => undefined),
      }),
    ).resolves.toBeUndefined();

    expect(mocks.settleDerivativeIfOwned).toHaveBeenCalledWith(
      "derivative-1",
      "job-1",
      { status: "stale" },
    );
  });
});
