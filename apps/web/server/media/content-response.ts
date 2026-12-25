import { contentDisposition } from "@/server/downloads/content-disposition";
import { servedMimeType } from "@/server/downloads/served-type";
import { open } from "node:fs/promises";

import {
  parseSingleByteRange,
  respondWithFile,
} from "@/server/downloads/range-response";
import { getStoragePath } from "@/server/storage";
import { markContentMissing } from "@/server/files/content-missing";
import { filesRepository } from "@/server/files/repository";
import type { StoredFile } from "@/server/files/types";
import { assertStorageEntityReadable } from "@/server/storage-read-guard";
import {
  getPublicShareSafeInlineMimeType,
  PUBLIC_SHARE_CONTENT_SECURITY_POLICY,
} from "./public-share-content-policy";

export const INLINE_MEDIA_OPEN_ENDED_RANGE_BYTES = 2 * 1024 * 1024;

export class MediaContentError extends Error {
  readonly status: number;
  readonly headers: HeadersInit | undefined;

  constructor(
    status: number,
    message: string,
    options?: {
      headers?: HeadersInit;
    },
  ) {
    super(message);
    this.name = "MediaContentError";
    this.status = status;
    this.headers = options?.headers;
  }
}

// A text editor saves against this tag, so it must name the exact bytes sent.
// createInlineOriginalContentResponse checks it again once the bytes are open.
const versionTag = (file: StoredFile) => `"${file.storageRevision ?? 0}"`;

const createBaseHeaders = (file: StoredFile): Record<string, string> => ({
  "cache-control": "private, max-age=0, must-revalidate",
  etag: versionTag(file),
  "content-disposition": contentDisposition("inline", file.name),
  "content-type": servedMimeType(file.mimeType),
  "x-content-type-options": "nosniff",
  // HTML or SVG opened straight from this URL must not run scripts on the
  // drive's origin. The viewer shows images with <img>, where they never run.
  ...(getPublicShareSafeInlineMimeType(file.mimeType)
    ? {}
    : { "content-security-policy": PUBLIC_SHARE_CONTENT_SECURITY_POLICY }),
});

export const createMediaErrorResponse = (error: MediaContentError) =>
  new Response(error.message, {
    status: error.status,
    headers: {
      "content-type": "text/plain; charset=utf-8",
      "cache-control": "no-store",
      ...error.headers,
    },
  });

const isMissingStorageObject = (error: unknown) => {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === "ENOENT" || code === "EISDIR";
};

const fileChangedError = () =>
  new MediaContentError(
    503,
    "The file changed while it was opening. Try again.",
  );

// A storage change writes the bytes before it raises the revision. So after
// open(), no running change and the same revision mean the handle holds the
// bytes of the revision the caller read, and a missing path is really missing.
const assertRecordCurrent = async (file: StoredFile) => {
  await assertStorageEntityReadable("file", file.id);
  const current = await filesRepository.findFileById(file.id);
  if ((current?.storageRevision ?? 0) !== (file.storageRevision ?? 0)) {
    throw fileChangedError();
  }
};

// Ranged, full, and refused inline responses each answer differently.
// fallow-ignore-next-line complexity
export const createInlineOriginalContentResponse = async ({
  request,
  file,
}: {
  request: Request;
  file: StoredFile;
}): Promise<Response> => {
  if (!file.viewerKind) {
    throw new MediaContentError(
      404,
      "Inline viewing is not supported for this file type.",
    );
  }

  const storagePath = getStoragePath(file.storageKey);

  let fileHandle;

  try {
    fileHandle = await open(storagePath, "r");
  } catch (error) {
    if (isMissingStorageObject(error)) {
      // A move can take the file away mid-read. That is not a missing file.
      if (!(await markContentMissing(file))) throw fileChangedError();
    }

    throw new MediaContentError(404, "File content is unavailable.");
  }

  try {
    await assertRecordCurrent(file);

    const { size } = await fileHandle.stat();
    const headers = createBaseHeaders(file);
    const respond = (range?: ReturnType<typeof parseSingleByteRange>) =>
      respondWithFile(fileHandle, size, headers, range, request.signal);

    if (file.viewerKind === "image") return respond();
    headers["accept-ranges"] = "bytes";

    const ifRange = request.headers.get("if-range");
    // A range of a version the caller no longer has would mix two versions.
    const rangeHeader =
      ifRange === null || ifRange === versionTag(file)
        ? request.headers.get("range")
        : null;
    if (!rangeHeader) return respond();

    return respond(
      parseSingleByteRange(
        rangeHeader,
        size,
        file.viewerKind === "video"
          ? INLINE_MEDIA_OPEN_ENDED_RANGE_BYTES
          : undefined,
      ),
    );
  } catch (error) {
    await fileHandle.close().catch(() => {});
    throw error;
  }
};
