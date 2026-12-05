import { stat } from "node:fs/promises";

import { needsPhotoPreview } from "@staaash/config/media-types";
import {
  DERIVATIVE_KIND_PHOTO,
  DERIVATIVE_KIND_PREVIEW,
  DERIVATIVE_PROFILE_OF,
  DERIVATIVE_STATUS_READY,
  findDerivative,
  findReadyDerivative,
  type DerivativeKind,
  type MediaDerivativeRecord,
} from "@staaash/db/media-derivatives";

import type { FileSummary } from "@/server/files/types";
import { queuePhotoPreview } from "@/server/media/derivative-content-response";
import { getPublicShareSafeInlineMimeType } from "@/server/media/public-share-content-policy";
import { getStoragePath } from "@/server/storage";
import { assertStorageEntityReadable } from "@/server/storage-read-guard";

import type { PublicShareFilePreview } from "./types";

type StoredReadyDerivative = MediaDerivativeRecord & {
  sizeBytes: bigint;
  storageKey: string;
};

const findPreviewDerivative = async (
  fileId: string,
  kind: DerivativeKind,
): Promise<MediaDerivativeRecord | null> => {
  try {
    return await findReadyDerivative(fileId, kind, DERIVATIVE_PROFILE_OF[kind]);
  } catch {
    return null;
  }
};

const isStoredReadyDerivative = (
  derivative: MediaDerivativeRecord | null,
): derivative is StoredReadyDerivative =>
  derivative?.status === DERIVATIVE_STATUS_READY &&
  Boolean(derivative.storageKey) &&
  derivative.sizeBytes !== null;

const isReadableDerivativeFile = async (storageKey: string) => {
  try {
    return (await stat(getStoragePath(storageKey))).isFile();
  } catch {
    return false;
  }
};

// A visitor opening a share is a first view too, so a photo shared before
// photo previews existed still gets its JPEG.
const preparePhoto = async (
  fileId: string,
): Promise<PublicShareFilePreview> => {
  const photo = await findDerivative(
    fileId,
    DERIVATIVE_KIND_PHOTO,
    DERIVATIVE_PROFILE_OF[DERIVATIVE_KIND_PHOTO],
  );
  return {
    safeInlineMimeType: null,
    previewComing: await queuePhotoPreview(fileId, photo?.status),
  };
};

export const getPublicShareFilePreview = async (
  file: FileSummary,
): Promise<PublicShareFilePreview | null> => {
  const kind = needsPhotoPreview(file)
    ? DERIVATIVE_KIND_PHOTO
    : file.viewerKind === "video"
      ? DERIVATIVE_KIND_PREVIEW
      : null;
  if (!kind) return null;
  await assertStorageEntityReadable("file", file.id);

  const found = await findPreviewDerivative(file.id, kind);
  const ready = isStoredReadyDerivative(found) ? found : null;
  if (ready) await assertStorageEntityReadable("derivative", ready.id);
  if (!ready || !(await isReadableDerivativeFile(ready.storageKey))) {
    return kind === DERIVATIVE_KIND_PHOTO
      ? preparePhoto(file.id).catch(() => null)
      : null;
  }

  return {
    safeInlineMimeType: getPublicShareSafeInlineMimeType(ready.mimeType ?? ""),
  };
};
