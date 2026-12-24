import path from "node:path";
import { mkdir, rm, stat } from "node:fs/promises";
import { pipeline } from "node:stream/promises";
import { createWriteStream, type ReadStream } from "node:fs";

import { z } from "zod";
import { createZipArchiveStream } from "@staaash/config/zip";
import { readArchiveSelection } from "@staaash/db/archive-selection";
import type { BackgroundJobRecord } from "@staaash/db/jobs";
import {
  StorageAdmissionCancelledError,
  waitForStorageAdmission,
} from "@staaash/db/storage-transactions";
import {
  findZipArchiveById,
  updateZipArchiveProcessing,
  updateZipArchiveFailed,
  ZIP_ARCHIVE_STATUS_READY,
} from "@staaash/db/zip-archives";
import { calculateStorageFileChecksum } from "@staaash/db/storage-mutation-executor";
import { listBlockingStorageMutationsForEntities } from "@staaash/db/storage-mutations";

import type { WorkerStoragePaths } from "../storage-maintenance.js";
import { safeResolveStoragePath } from "../storage-maintenance.js";
import type { JobContext } from "../job-context.js";
import { TerminalJobError } from "../job-context.js";
import {
  assertWorkerMutationMayStart,
  buildArtifactPublishSteps,
  runWorkerStorageMutation,
  StorageMutationOwnedError,
} from "../durable-storage-mutation.js";

const PROGRESS_MS = 1_000;

type ZipArchiveGeneratePayload = {
  archiveId: string;
};

const zipArchiveIdsSchema = z.object({
  fileIds: z.array(z.string()),
  folderIds: z.array(z.string()),
  locked: z.boolean().default(false),
});

// The browser shows this text, so a full disk must not read as "ENOSPC".
const zipFailureMessage = (error: unknown) => {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  if (code === "ENOSPC" || code === "EDQUOT")
    return "The server is out of disk space, so the zip couldn't be made. The owner needs to free some first.";
  return error instanceof Error ? error.message : "Unknown zip error.";
};

export const handleZipArchiveGenerate = async (
  job: BackgroundJobRecord,
  storagePaths: WorkerStoragePaths,
  context?: JobContext,
): Promise<void> => {
  const payload = job.payloadJson as ZipArchiveGeneratePayload;
  const { archiveId } = payload;

  const archive = await findZipArchiveById(archiveId);
  if (!archive || archive.status === ZIP_ARCHIVE_STATUS_READY) {
    return;
  }

  const parsedIds = zipArchiveIdsSchema.safeParse(archive.idsJson);
  if (!parsedIds.success) {
    throw new TerminalJobError("Invalid zip archive selection.", "payload");
  }

  const idsJson = parsedIds.data;
  const { fileIds, folderIds, locked } = idsJson;
  const userId = archive.userId;
  const publishMutationId = `archive-publish-${archiveId}-${job.id}`;
  if ((await assertWorkerMutationMayStart(publishMutationId)) === "succeeded") {
    return;
  }

  await updateZipArchiveProcessing(archiveId);

  const tmpDir = path.resolve(storagePaths.tmpRoot, "archives");
  await mkdir(tmpDir, { recursive: true });
  const tmpPath = path.resolve(tmpDir, `${archiveId}.zip.tmp`);

  let wroteTemporaryOutput = false;
  try {
    await context?.updateProgress({ stage: "loading_selection", archiveId });

    const selection = await waitForStorageAdmission(
      async () => {
        const selection = await readArchiveSelection(
          userId,
          fileIds,
          folderIds,
          locked,
        );
        const { filesToZip } = selection;
        const [blockedFiles, blockedFolders] = await Promise.all([
          listBlockingStorageMutationsForEntities({
            entityType: "file",
            entityIds: filesToZip.map((file) => file.id),
          }),
          listBlockingStorageMutationsForEntities({
            entityType: "folder",
            entityIds: selection.allFolders.map((folder) => folder.id),
          }),
        ]);
        const blocked = blockedFiles[0] ?? blockedFolders[0];
        if (blocked) {
          throw new StorageMutationOwnedError(
            blocked.mutation.id,
            new Error("An archive source has an unfinished storage mutation."),
          );
        }
        return selection;
      },
      {
        signal: context?.signal,
        retryable: (error) => error instanceof StorageMutationOwnedError,
      },
    );

    const { allFolders, filesToZip, fileName, directories } = selection;
    const assertContentMatches = (contentKey: string) => {
      // Released jobs have ID-only keys and must still finish after an upgrade.
      if (
        archive.contentKey.startsWith("v2:") &&
        contentKey !== archive.contentKey
      ) {
        throw new TerminalJobError(
          "The selected files changed. Download them again.",
          "archive_selection_changed",
        );
      }
    };
    assertContentMatches(selection.contentKey);
    const totalBytes = filesToZip.reduce(
      (total, file) => total + file.sizeBytes,
      0n,
    );
    let packedBytes = 0;
    let source: ReadStream | undefined;
    const reportProgress = async () =>
      context?.updateProgress({
        stage: "writing_archive",
        archiveId,
        fileCount: filesToZip.length,
        processedBytes: String(packedBytes + (source?.bytesRead ?? 0)),
        totalBytes: String(totalBytes),
      });
    // From here on it is only a number for the person waiting.
    const showProgress = () => reportProgress().catch(() => undefined);
    // Fails when another worker has the job, before any packing.
    await reportProgress();
    const entries = selection.entries.map(({ file, archivePath }) => ({
      filePath: safeResolveStoragePath(storagePaths.filesRoot, file.storageKey),
      archivePath,
    }));

    const output = await createZipArchiveStream(
      entries,
      directories,
      (next) => {
        packedBytes += source?.bytesRead ?? 0;
        source = next;
      },
    );

    // Write zip stream to temp file
    wroteTemporaryOutput = true;
    const progressTimer = setInterval(() => void showProgress(), PROGRESS_MS);
    try {
      await pipeline(output, createWriteStream(tmpPath));
    } finally {
      clearInterval(progressTimer);
    }
    await showProgress();

    assertContentMatches(
      (await readArchiveSelection(userId, fileIds, folderIds, locked))
        .contentKey,
    );

    // Move to final location
    const storageKey = `archives/${archiveId}.zip`;
    safeResolveStoragePath(storagePaths.filesRoot, storageKey);
    const { size } = await stat(tmpPath);
    const tmpKey = path
      .relative(storagePaths.filesRoot, tmpPath)
      .split(path.sep)
      .join("/");
    const checksum = await calculateStorageFileChecksum(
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
    const readyData = {
      status: "ready",
      storageKey,
      fileName,
      sizeBytes: String(size),
      fileCount: filesToZip.length,
      error: null,
    };
    await runWorkerStorageMutation({
      mutationId: publishMutationId,
      kind: "archive_publish",
      ownerUserId: userId,
      idempotencyKey: `archive-publish:${job.id}`,
      storagePaths,
      signal: context?.signal,
      metadataOperations: [
        {
          action: "update",
          entityType: "archive",
          entityId: archiveId,
          preRevision: archive.storageRevision,
          data: readyData,
        },
      ],
      steps: buildArtifactPublishSteps({
        mutationId: publishMutationId,
        tmpKey,
        storageKey,
        sizeBytes: BigInt(size),
        checksum,
        oldChecksum,
      }),
      entities: [
        ...filesToZip.map((file) => ({
          entityType: "file" as const,
          entityId: file.id,
          preRevision: file.storageRevision,
          postRevision: file.storageRevision,
          beforeJson: null,
          afterJson: null,
        })),
        ...allFolders.map((folder) => ({
          entityType: "folder" as const,
          entityId: folder.id,
          preRevision: folder.storageRevision,
          postRevision: folder.storageRevision,
          beforeJson: null,
          afterJson: null,
        })),
        {
          entityType: "archive",
          entityId: archiveId,
          preRevision: archive.storageRevision,
          postRevision: archive.storageRevision + 1,
          beforeJson: { status: archive.status },
          afterJson: readyData,
        },
      ],
    });
    // The zip is published, so a failure here must not mark it as failed.
    await context
      ?.updateProgress({ stage: "ready", archiveId })
      .catch(() => undefined);
  } catch (error) {
    if (
      error instanceof StorageMutationOwnedError ||
      error instanceof StorageAdmissionCancelledError
    ) {
      throw error;
    }
    if (wroteTemporaryOutput) await rm(tmpPath, { force: true });
    await updateZipArchiveFailed(archiveId, zipFailureMessage(error));
    throw error;
  }
};
