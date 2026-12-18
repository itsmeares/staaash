import { httpError } from "@/server/http/core";
import { videoCopy } from "@/server/media/video-copy";

import { sharingService } from "./service";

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
