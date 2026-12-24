import { z } from "zod";
import { findZipArchiveProgress } from "@staaash/db/jobs";
import {
  ZIP_ARCHIVE_STATUS_PROCESSING,
  ZIP_ARCHIVE_STATUS_READY,
} from "@staaash/db/zip-archives";

import {
  assertStorageEntityReadable,
  StorageEntityUnavailableError,
} from "@/server/storage-read-guard";

export async function getReadableArchiveStatus(archive: {
  id: string;
  status: string;
}) {
  if (archive.status !== ZIP_ARCHIVE_STATUS_READY) return archive.status;
  try {
    await assertStorageEntityReadable("archive", archive.id);
    return ZIP_ARCHIVE_STATUS_READY;
  } catch (error) {
    if (
      !(error instanceof StorageEntityUnavailableError) ||
      error.code === "STORAGE_RECOVERY_REQUIRED"
    ) {
      throw error;
    }
    return ZIP_ARCHIVE_STATUS_PROCESSING;
  }
}

// A worker from before this version leaves the byte counts out.
const progressSchema = z.object({
  fileCount: z.number().nullable().catch(null),
  processedBytes: z.string().nullable().catch(null),
  totalBytes: z.string().nullable().catch(null),
});

const NO_PROGRESS = { fileCount: null, processedBytes: null, totalBytes: null };

/** How far a zip is, in bytes of the files that go into it. */
export async function getArchiveProgress(archive: {
  id: string;
  status: string;
}): Promise<z.infer<typeof progressSchema>> {
  if (archive.status !== ZIP_ARCHIVE_STATUS_PROCESSING) return NO_PROGRESS;
  const parsed = progressSchema.safeParse(
    await findZipArchiveProgress(archive.id),
  );
  return parsed.success ? parsed.data : NO_PROGRESS;
}
