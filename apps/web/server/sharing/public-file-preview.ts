import { stat } from "node:fs/promises";

import { needsPhotoPreview } from "@staaash/config/media-types";
import {
  DERIVATIVE_KIND_PHOTO,
  DERIVATIVE_KIND_PREVIEW,
  DERIVATIVE_PROFILE_OF,
  DERIVATIVE_STATUS_READY,
  findReadyDerivative,
  type DerivativeKind,
  type MediaDerivativeRecord,
} from "@staaash/db/media-derivatives";

import type { FileSummary } from "@/server/files/types";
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

  const derivative = await findPreviewDerivative(file.id, kind);
  if (!isStoredReadyDerivative(derivative)) return null;
  await assertStorageEntityReadable("derivative", derivative.id);
  if (!(await isReadableDerivativeFile(derivative.storageKey))) return null;

  return {
    safeInlineMimeType: getPublicShareSafeInlineMimeType(
      derivative.mimeType ?? "",
    ),
  };
};
