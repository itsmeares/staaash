import { retrievalService } from "./service";

/** Recent is a convenience: failing to write it never fails the request. */
const bestEffort =
  <Input extends object>(record: (input: Input) => Promise<void>) =>
  async (input: Input) => {
    try {
      await record(input);
    } catch (error) {
      console.error("recent-tracking: failed to record access", {
        ...input,
        error,
      });
    }
  };

export const recordFileAccessBestEffort = bestEffort(
  retrievalService.recordFileAccess,
);
export const recordFilesAccessBestEffort = bestEffort(
  retrievalService.recordFilesAccess,
);
export const recordFolderAccessBestEffort = bestEffort(
  retrievalService.recordFolderAccess,
);
