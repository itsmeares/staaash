import { createHash } from "node:crypto";
import { type FileHandle, open } from "node:fs/promises";

import { StorageMutationRejectedError } from "@staaash/db/storage-mutations";

import { createRangeResponseFromHandle } from "@/server/downloads/range-response";
import { getStoragePath } from "@/server/storage";
import { assertStorageEntityReadable } from "@/server/storage-read-guard";

import {
  isMissingStorageObject,
  markContentDamaged,
  markContentMissing,
} from "./content-missing";
import { filesRepository } from "./repository";
import type { StoredFile } from "./types";

const fileChanged = () =>
  new StorageMutationRejectedError("STORAGE_ITEM_CHANGED");

/**
 * Opens a file's bytes, or null when there are none; the file is marked
 * missing then. Paths are the names people gave, so after a rename another
 * file can sit at this one. A storage change writes the bytes before it raises
 * the revision. So after open(), no running change and the same revision mean
 * the handle holds the bytes of the revision the caller read.
 */
export const openStoredFile = async (
  file: Pick<StoredFile, "id" | "storageKey" | "storageRevision">,
) => {
  let handle;
  try {
    handle = await open(getStoragePath(file.storageKey), "r");
  } catch (error) {
    if (!isMissingStorageObject(error)) throw error;
    // A move can take the file away mid-read. That is not a missing file.
    if (!(await markContentMissing(file))) throw fileChanged();
    return null;
  }
  try {
    await assertStorageEntityReadable("file", file.id);
    const current = await filesRepository.findFileById(file.id);
    // Deleted for good means the path may already belong to another file.
    if (
      !current ||
      (current.storageRevision ?? 0) !== (file.storageRevision ?? 0)
    )
      throw fileChanged();
    return handle;
  } catch (error) {
    await handle.close().catch(() => {});
    throw error;
  }
};

/** Takes the mark off a damaged file once all its bytes turn out right. */
const checkWhileSending = (
  response: Response,
  file: Pick<StoredFile, "id" | "contentChecksum" | "storageRevision">,
) => {
  if (response.status !== 200 || !response.body) return response;
  const hash = createHash("sha256");
  const body = response.body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        hash.update(chunk);
        controller.enqueue(chunk);
      },
      async flush() {
        if (hash.digest("hex") === file.contentChecksum?.toLowerCase())
          await markContentDamaged(file, false);
      },
    }),
  );
  return new Response(body, response);
};

/**
 * Sends an opened file as a download. Damage stops the first download, or
 * makes this null, and marks the file. From then on its list says so, and a
 * download sends the bytes as they are: they may be all that is left.
 */
export const sendStoredFile = async (
  request: Request,
  handle: FileHandle,
  file: Pick<
    StoredFile,
    | "id"
    | "name"
    | "sizeBytes"
    | "contentChecksum"
    | "storageRevision"
    | "storageDamagedAt"
  >,
  mimeType: string,
) => {
  const response = await createRangeResponseFromHandle(
    request,
    handle,
    file.storageDamagedAt ? (await handle.stat()).size : file.sizeBytes,
    mimeType,
    file.name,
    file.storageDamagedAt ? null : file.contentChecksum,
    () => void markContentDamaged(file),
  );
  return response && file.storageDamagedAt
    ? checkWhileSending(response, file)
    : response;
};
