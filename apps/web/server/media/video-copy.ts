import { scheduleDerivativeGenerate } from "@staaash/db/media-derivatives";

import { getPrivatePreviewStatus } from "@/server/files/derivative-status";
import { getSystemSettings } from "@/server/settings";

import { shouldGenerateMediaPreview } from "./preview-generation-policy";

/**
 * The playable copy of a video the caller may read. A viewer whose browser
 * shows no picture asks for one. Asking again while one exists, is being
 * made, or failed changes nothing, so a viewer cannot make the server convert
 * a file twice. Asking follows the first-play setting; Generate in Details
 * stays the owner's way past it.
 */
export const videoCopy = async (fileId: string, make: boolean) => {
  const state = await getPrivatePreviewStatus(fileId);
  if (!make || (state.status !== "none" && state.status !== "stale")) {
    return state;
  }
  if (!shouldGenerateMediaPreview(await getSystemSettings(), "first-view")) {
    return state;
  }
  const { job } = await scheduleDerivativeGenerate({
    fileId,
    reason: "unplayable",
  });
  return {
    status: job.status === "running" ? "processing" : "queued",
    generatedAt: null,
  };
};
