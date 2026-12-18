import path from "node:path";
import { access, mkdir, rm, stat } from "node:fs/promises";

import { getPrisma } from "@staaash/db/client";
import type { BackgroundJobRecord } from "@staaash/db/jobs";
import { StorageAdmissionCancelledError } from "@staaash/db/storage-transactions";
import { photoPreviewSource } from "@staaash/config/media-types";
import {
  DERIVATIVE_KIND_PHOTO,
  DERIVATIVE_KIND_PREVIEW,
  DERIVATIVE_KIND_THUMBNAIL,
  DERIVATIVE_PROFILE_OF,
  DERIVATIVE_STATUS_FAILED,
  DERIVATIVE_STATUS_PROCESSING,
  DERIVATIVE_STATUS_READY,
  DERIVATIVE_STATUS_STALE,
  buildDerivativeStorageKey,
  canHaveThumbnail,
  isDerivativeKindEnabled,
  settleDerivativeIfOwned,
  upsertDerivativeQueued,
} from "@staaash/db/media-derivatives";
import { calculateStorageFileChecksum } from "@staaash/db/storage-mutation-executor";
import {
  findBlockingStorageMutationForEntity,
  findStorageMutationByIdempotencyKey,
} from "@staaash/db/storage-mutations";

import type { WorkerStoragePaths } from "../storage-maintenance.js";
import type { JobContext } from "../job-context.js";
import { safeResolveStoragePath } from "../storage-maintenance.js";
import {
  getFfmpegHealth,
  isStreamCopyCompatible,
  canDecodePicture,
  runFfmpegCardPicture,
  runFfmpegPhoto,
  runFfmpegStreamCopy,
  findTileGrid,
  runFfmpegThumbnail,
  runFfmpegTranscode,
  runFfprobe,
} from "../ffmpeg.js";
import {
  getLibrawVersion,
  RawUnreadableError,
  withRawPicture,
} from "../raw.js";
import {
  buildArtifactPublishSteps,
  runWorkerStorageMutation,
  StorageMutationOwnedError,
} from "../durable-storage-mutation.js";
import { PICTURE_BACKGROUND, hasPrintPicture } from "../model-picture.js";
import {
  CardPictureError,
  readCardPictureInThread,
} from "../model-picture-thread.js";

type FileRecord = {
  id: string;
  ownerUserId: string;
  mimeType: string;
  sizeBytes: bigint;
  storageKey: string;
  deletedAt: Date | null;
  storageRevision: number;
};

type SystemSettingsRecord = {
  mediaThumbnailsEnabled: boolean;
  mediaPreviewEnabled: boolean;
  mediaPreviewThresholdBytes: bigint;
  mediaPreviewMaxHeight: number;
  mediaPreviewCrf: number;
};

type PrismaClient = {
  file: {
    findUnique(args: object): Promise<FileRecord | null>;
  };
  systemSettings: {
    findUnique(args: object): Promise<SystemSettingsRecord | null>;
  };
  mediaDerivative: {
    findUnique(args: object): Promise<{
      id: string;
      status: string;
      storageRevision?: number;
    } | null>;
    upsert(args: object): Promise<{ id: string; status: string }>;
    update(args: object): Promise<{ id: string; status: string }>;
  };
};

type MediaDerivativeGeneratePayload = {
  fileId: string;
  kind: string;
  profile: string;
  reason: string;
};

const parsePayload = (payloadJson: unknown): MediaDerivativeGeneratePayload => {
  const p = payloadJson as Record<string, unknown>;
  if (
    typeof p.fileId !== "string" ||
    typeof p.kind !== "string" ||
    typeof p.profile !== "string" ||
    typeof p.reason !== "string"
  ) {
    throw new Error("Invalid media.derivative.generate payload.");
  }
  return {
    fileId: p.fileId,
    kind: p.kind,
    profile: p.profile,
    reason: p.reason,
  };
};

const DEFAULT_SETTINGS: SystemSettingsRecord = {
  mediaThumbnailsEnabled: true,
  mediaPreviewEnabled: true,
  mediaPreviewThresholdBytes: 367001600n,
  mediaPreviewMaxHeight: 1080,
  mediaPreviewCrf: 22,
};

// fallow-ignore-next-line complexity
export const handleMediaDerivativeGenerate = async (
  job: BackgroundJobRecord,
  storagePaths: WorkerStoragePaths,
  context?: JobContext,
): Promise<void> => {
  // Releases before link cards used thumbnails queued share posters. They
  // finish without FFmpeg too, so they never sit failing in the queue.
  const payload = parsePayload(job.payloadJson);
  if (payload.kind === "poster") return;

  const health = getFfmpegHealth();
  if (!health.available) {
    throw new Error(
      `Media preview generation unavailable: FFmpeg not found. ${health.lastProbeError ?? ""}`.trim(),
    );
  }

  const prisma = getPrisma() as unknown as PrismaClient;

  const rawSettings = await prisma.systemSettings.findUnique({
    where: { id: "singleton" },
    select: {
      mediaThumbnailsEnabled: true,
      mediaPreviewEnabled: true,
      mediaPreviewThresholdBytes: true,
      mediaPreviewMaxHeight: true,
      mediaPreviewCrf: true,
    } as object,
  });
  const settings: SystemSettingsRecord = rawSettings ?? DEFAULT_SETTINGS;

  const isThumbnail = payload.kind === DERIVATIVE_KIND_THUMBNAIL;
  const isPhoto = payload.kind === DERIVATIVE_KIND_PHOTO;
  const kind = isThumbnail
    ? DERIVATIVE_KIND_THUMBNAIL
    : isPhoto
      ? DERIVATIVE_KIND_PHOTO
      : DERIVATIVE_KIND_PREVIEW;
  const isVideoCopy = kind === DERIVATIVE_KIND_PREVIEW;
  if (!isDerivativeKindEnabled(settings, kind)) {
    return;
  }

  const file = await prisma.file.findUnique({
    where: { id: payload.fileId },
    select: {
      id: true,
      ownerUserId: true,
      mimeType: true,
      sizeBytes: true,
      storageKey: true,
      deletedAt: true,
      storageRevision: true,
    } as object,
  });

  if (!file || file.deletedAt !== null) {
    throw new Error(`File ${payload.fileId} not found or deleted.`);
  }

  const isVideo = file.mimeType.startsWith("video/");
  // The storage key ends in the file's name, which is all the type rules read.
  const photoSource = photoPreviewSource({
    mimeType: file.mimeType,
    name: file.storageKey,
  });
  const eligible = isThumbnail
    ? canHaveThumbnail(file.mimeType, file.storageKey)
    : isPhoto
      ? photoSource !== null
      : isVideo;
  if (!eligible) return;
  if (photoSource === "raw" && getLibrawVersion() === null) {
    throw new Error("RAW photo previews unavailable: LibRaw not found.");
  }

  const profile = DERIVATIVE_PROFILE_OF[kind];

  if (
    kind === DERIVATIVE_KIND_PREVIEW &&
    payload.reason !== "manual-regenerate" &&
    payload.reason !== "unplayable" &&
    file.sizeBytes < settings.mediaPreviewThresholdBytes
  ) {
    return;
  }

  // A viewer asked because no copy was ready. Another job may have made one
  // since, and starting over would hide it until this one finishes.
  if (
    payload.reason === "unplayable" &&
    (
      await prisma.mediaDerivative.findUnique({
        where: { fileId_kind_profile: { fileId: file.id, kind, profile } },
        select: { status: true },
      })
    )?.status === DERIVATIVE_STATUS_READY
  ) {
    return;
  }

  const publication = await findStorageMutationByIdempotencyKey(
    `derivative-publish:${job.id}`,
  );
  if (publication) {
    if (publication.status === "succeeded") return;
    throw new StorageMutationOwnedError(publication.id);
  }

  const derivative = await upsertDerivativeQueued(
    file.id,
    kind,
    profile,
    job.id,
  );
  const publishMutationId = `derivative-publish-${derivative.id}-${job.id}`;

  await (getPrisma() as unknown as PrismaClient).mediaDerivative.update({
    where: { id: derivative.id },
    data: { status: DERIVATIVE_STATUS_PROCESSING, error: null } as object,
  });

  const inputPath = safeResolveStoragePath(
    storagePaths.filesRoot,
    file.storageKey,
  );
  const blockingInputMutation = await findBlockingStorageMutationForEntity({
    entityType: "file",
    entityId: file.id,
  });
  if (blockingInputMutation) {
    throw new StorageMutationOwnedError(
      blockingInputMutation.mutation.id,
      new Error("Source file has an unfinished storage mutation."),
    );
  }
  const storageKey = buildDerivativeStorageKey(
    file.ownerUserId,
    file.id,
    profile,
  );
  safeResolveStoragePath(storagePaths.filesRoot, storageKey);
  const tmpDir = path.resolve(storagePaths.tmpRoot, "derivatives");
  const tmpPath = path.resolve(
    tmpDir,
    `${derivative.id}.${isVideoCopy ? "mp4" : "jpg"}.tmp`,
  );

  await mkdir(tmpDir, { recursive: true });

  let cancelledByAdmin = false;
  const controller = new AbortController();
  const abortFromContext = () => {
    cancelledByAdmin = true;
    controller.abort();
  };
  context?.signal.addEventListener("abort", abortFromContext, { once: true });

  const cancelPollId = setInterval(() => {
    if (context?.signal.aborted) {
      cancelledByAdmin = true;
      controller.abort();
      return;
    }

    void (getPrisma() as unknown as PrismaClient).mediaDerivative
      .findUnique({
        where: { id: derivative.id },
        select: { status: true } as object,
      })
      .then((current) => {
        if (current?.status === DERIVATIVE_STATUS_STALE) {
          cancelledByAdmin = true;
          controller.abort();
        }
      })
      .catch(() => {
        // ignore transient DB errors during poll
      });
  }, 3000);

  let outputStats;
  let outputProbe;
  try {
    if (context?.signal.aborted) abortFromContext();
    controller.signal.throwIfAborted();
    if (isThumbnail && hasPrintPicture(file.storageKey)) {
      await context?.updateProgress({
        stage: "capturing-thumbnail",
        fileId: file.id,
      });
      const picture = await readCardPictureInThread(
        inputPath,
        file.storageKey,
        controller.signal,
      );
      await runFfmpegCardPicture(
        picture.bytes,
        tmpPath,
        PICTURE_BACKGROUND,
        controller.signal,
      ).catch(async (error: unknown) => {
        // Only a picture FFmpeg cannot decode stays broken. A full disk,
        // a busy machine, a stop or a timeout may pass, so those are tried
        // again.
        if (
          controller.signal.aborted ||
          (error instanceof Error && error.name === "TimeoutError") ||
          (await canDecodePicture(picture.bytes, controller.signal))
        )
          throw error;
        throw new CardPictureError("The picture in this file can't be read.");
      });
    } else {
      await context?.updateProgress({ stage: "probing", fileId: file.id });
      // FFprobe cannot read most RAW files.
      const probe =
        photoSource === "raw"
          ? null
          : await runFfprobe(inputPath, controller.signal);
      if (
        probe &&
        isThumbnail &&
        file.mimeType.startsWith("audio/") &&
        !probe.streams.some((stream) => stream.codec_type === "video")
      ) {
        await settleDerivativeIfOwned(derivative.id, job.id, {
          status: DERIVATIVE_STATUS_FAILED,
          error: "No cover art in this file.",
        });
        return;
      }
      await context?.updateProgress({
        stage: isThumbnail
          ? "capturing-thumbnail"
          : isPhoto
            ? "drawing-photo"
            : "encoding",
        fileId: file.id,
      });
      const draw = (picture: string) =>
        isPhoto
          ? runFfmpegPhoto(picture, tmpPath, controller.signal)
          : runFfmpegThumbnail(
              picture,
              tmpPath,
              isVideo,
              controller.signal,
              findTileGrid(probe),
            );
      if (!isVideoCopy) {
        await (photoSource === "raw"
          ? withRawPicture(
              inputPath,
              storagePaths.tmpRoot,
              controller.signal,
              draw,
            )
          : draw(inputPath));
      } else if (
        probe &&
        isStreamCopyCompatible(probe, settings.mediaPreviewMaxHeight)
      ) {
        await runFfmpegStreamCopy(inputPath, tmpPath, controller.signal);
      } else {
        await runFfmpegTranscode(
          inputPath,
          tmpPath,
          settings.mediaPreviewMaxHeight,
          settings.mediaPreviewCrf,
          controller.signal,
        );
      }
    }
    await context?.updateProgress({ stage: "committing", fileId: file.id });
    await access(tmpPath);
    outputStats = await stat(tmpPath);
    outputProbe = await runFfprobe(tmpPath, controller.signal);
  } catch (err) {
    await rm(tmpPath, { force: true });
    if (cancelledByAdmin) {
      await settleDerivativeIfOwned(derivative.id, job.id, {
        status: DERIVATIVE_STATUS_STALE,
      });
      return;
    }
    // The same bytes fail the same way next time, so these are not retried.
    const final =
      err instanceof RawUnreadableError || err instanceof CardPictureError;
    await settleDerivativeIfOwned(derivative.id, job.id, {
      status: DERIVATIVE_STATUS_FAILED,
      error: final ? err.message : String(err),
    });
    if (final) return;
    throw err;
  } finally {
    clearInterval(cancelPollId);
    context?.signal.removeEventListener("abort", abortFromContext);
  }

  const visualStream = outputProbe.streams.find(
    (s) => s.codec_type === "video",
  );
  const audioStream = isVideoCopy
    ? outputProbe.streams.find((s) => s.codec_type === "audio")
    : null;
  const durationSeconds =
    isVideoCopy && outputProbe.format.duration
      ? parseFloat(outputProbe.format.duration)
      : null;

  // Guard: admin may have marked stale while we were processing.
  const current = await (
    getPrisma() as unknown as PrismaClient
  ).mediaDerivative.findUnique({
    where: { id: derivative.id },
    select: { status: true } as object,
  });
  if (current?.status === DERIVATIVE_STATUS_STALE) {
    await rm(tmpPath, { force: true });
    return;
  }

  const tmpKey = path
    .relative(storagePaths.filesRoot, tmpPath)
    .split(path.sep)
    .join("/");
  const newChecksum = await calculateStorageFileChecksum(
    storagePaths.filesRoot,
    tmpKey,
  );
  let oldChecksum: string | null = null;
  try {
    oldChecksum = await calculateStorageFileChecksum(
      storagePaths.filesRoot,
      storageKey,
    );
  } catch {
    oldChecksum = null;
  }
  const generatedAt = job.createdAt;
  const readyData = {
    storageKey,
    mimeType: isVideoCopy ? "video/mp4" : "image/jpeg",
    sizeBytes: String(outputStats.size),
    width: visualStream?.width ?? null,
    height: visualStream?.height ?? null,
    durationSeconds: Number.isFinite(durationSeconds) ? durationSeconds : null,
    videoCodec: isVideoCopy ? (visualStream?.codec_name ?? null) : null,
    audioCodec: audioStream?.codec_name ?? null,
    generatedAt: generatedAt.toISOString(),
    status: "ready",
    error: null,
  };
  if (context?.signal.aborted) {
    await rm(tmpPath, { force: true });
    await settleDerivativeIfOwned(derivative.id, job.id, {
      status: DERIVATIVE_STATUS_STALE,
    });
    return;
  }
  try {
    await runWorkerStorageMutation({
      mutationId: publishMutationId,
      kind: "derivative_publish",
      ownerUserId: file.ownerUserId,
      idempotencyKey: `derivative-publish:${job.id}`,
      storagePaths,
      // A purge of the original also deletes this derivative row.
      readStorageKeys: [file.storageKey],
      signal: context?.signal,
      metadataOperations: [
        {
          action: "update",
          entityType: "derivative",
          entityId: derivative.id,
          preRevision: derivative.storageRevision ?? 0,
          data: readyData,
        },
      ],
      steps: buildArtifactPublishSteps({
        mutationId: publishMutationId,
        tmpKey,
        storageKey,
        sizeBytes: BigInt(outputStats.size),
        checksum: newChecksum,
        oldChecksum,
      }),
      entities: [
        {
          entityType: "file",
          entityId: file.id,
          preRevision: file.storageRevision,
          postRevision: file.storageRevision,
          beforeJson: null,
          afterJson: null,
        },
        {
          entityType: "derivative",
          entityId: derivative.id,
          preRevision: derivative.storageRevision ?? 0,
          postRevision: (derivative.storageRevision ?? 0) + 1,
          beforeJson: { status: derivative.status },
          afterJson: readyData,
        },
      ],
    });
  } catch (error) {
    if (!(error instanceof StorageAdmissionCancelledError)) throw error;
    await rm(tmpPath, { force: true });
    await settleDerivativeIfOwned(derivative.id, job.id, {
      status: DERIVATIVE_STATUS_STALE,
    });
    return;
  }

  await context?.updateProgress({ stage: "ready", fileId: file.id });
};
