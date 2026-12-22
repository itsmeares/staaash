import { needsPhotoPreview } from "@staaash/config/media-types";
import {
  DERIVATIVE_KIND_PHOTO,
  DERIVATIVE_KIND_PREVIEW,
} from "@staaash/db/media-derivatives";

import { getPrivatePreviewStatus } from "@/server/files/derivative-status";
import { httpError } from "@/server/http/core";
import { videoCopy } from "@/server/media/video-copy";

import { sharingService } from "./service";

/** Whether a photo or video in a shared folder has its preview ready. */
export const sharedPreviewStatus = async (input: {
  token: string;
  fileId: string;
  shareAccessCookieValue: string | null;
}) => {
  const { file } = await sharingService.getSharedNestedFileContent(input);
  return getPrivatePreviewStatus(
    file.id,
    needsPhotoPreview(file) ? DERIVATIVE_KIND_PHOTO : DERIVATIVE_KIND_PREVIEW,
  );
};

/** The playable copy of a shared video, read or asked for by a visitor. */
export const sharedVideoCopy = async ({
  token,
  fileId,
  shareAccessCookieValue,
  make,
}: {
  token: string;
  fileId?: string;
  shareAccessCookieValue: string | null;
  make: boolean;
}) => {
  const { file } = fileId
    ? await sharingService.getSharedNestedFileContent({
        token,
        fileId,
        shareAccessCookieValue,
      })
    : await sharingService.getSharedFileContent({
        token,
        shareAccessCookieValue,
      });
  if (file.viewerKind !== "video") {
    throw httpError(404, "NOT_A_VIDEO", "This file is not a video.");
  }
  return videoCopy(file.id, make);
};
