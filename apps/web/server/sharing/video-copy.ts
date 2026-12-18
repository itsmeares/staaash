import { scheduleDerivativeGenerate } from "@staaash/db/media-derivatives";

import { getPrivatePreviewStatus } from "@/server/files/derivative-status";
import { httpError } from "@/server/http/core";
import { getSystemSettings } from "@/server/settings";

import { sharingService } from "./service";

/**
 * The playable copy of a shared video. A visitor whose browser shows no
 * picture asks for one; asking again while one exists or failed changes
 * nothing, so a visitor cannot make the server convert a file twice.
 */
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
  const state = await getPrivatePreviewStatus(file.id);
  if (!make || (state.status !== "none" && state.status !== "stale")) {
    return state;
  }
  if (!(await getSystemSettings()).mediaPreviewEnabled) {
    throw httpError(409, "PREVIEWS_DISABLED", "Smaller video copies are off.");
  }
  const { job } = await scheduleDerivativeGenerate({
    fileId: file.id,
    reason: "unplayable",
  });
  return {
    status: job.status === "running" ? "processing" : "queued",
    generatedAt: null,
  };
};
