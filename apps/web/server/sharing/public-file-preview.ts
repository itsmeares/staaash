import { stat } from "node:fs/promises";

import { needsPhotoPreview } from "@staaash/config/media-types";
import {
  DERIVATIVE_KIND_PHOTO,
  DERIVATIVE_KIND_PREVIEW,
  DERIVATIVE_PROFILE_OF,
  DERIVATIVE_STATUS_READY,
  findDerivative,
} from "@staaash/db/media-derivatives";

import type { FileSummary } from "@/server/files/types";
import { queuePhotoPreview } from "@/server/media/derivative-content-response";
import { getPublicShareSafeInlineMimeType } from "@/server/media/public-share-content-policy";
import { getStoragePath } from "@/server/storage";
import { assertStorageEntityReadable } from "@/server/storage-read-guard";

import type { PublicShareFilePreview } from "./types";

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

  // The share opens without a preview when the lookup fails.
  const found = await findDerivative(
    file.id,
    kind,
    DERIVATIVE_PROFILE_OF[kind],
  ).catch(() => null);
  if (
    found?.status === DERIVATIVE_STATUS_READY &&
    found.storageKey &&
    found.sizeBytes !== null
  ) {
    await assertStorageEntityReadable("derivative", found.id);
    if (await isReadableDerivativeFile(found.storageKey)) {
      return {
        safeInlineMimeType: getPublicShareSafeInlineMimeType(
          found.mimeType ?? "",
        ),
      };
    }
  }
  if (kind !== DERIVATIVE_KIND_PHOTO) return null;
  // A visitor opening a share is a first view too, so a photo shared before
  // photo previews existed still gets its JPEG.
  return {
    safeInlineMimeType: null,
    previewComing: await queuePhotoPreview(file.id, found?.status).catch(
      () => false,
    ),
  };
};
