import type { FileSummary, FilesActor } from "@/server/files/types";

import { retrievalService } from "./service";
import type { RecentAction } from "./types";

type FileAccessInput = FilesActor & {
  fileId: string;
  action: RecentAction;
};

type FolderAccessInput = FilesActor & {
  folderId: string;
  action: RecentAction;
};

export const recordFileAccessBestEffort = async ({
  actorUserId,
  actorRole,
  fileId,
  action,
}: FileAccessInput): Promise<void> => {
  try {
    await retrievalService.recordFileAccess({
      actorUserId,
      actorRole,
      fileId,
      action,
    });
  } catch (error) {
    console.error("recent-tracking: failed to record file access", {
      action,
      targetKind: "file",
      targetId: fileId,
      actorUserId,
      error,
    });
  }
};

export const recordFilesAccessBestEffort = async (
  input: FilesActor & { files: FileSummary[]; action: RecentAction },
): Promise<void> => {
  try {
    await retrievalService.recordFilesAccess(input);
  } catch (error) {
    console.error("recent-tracking: failed to record file access", {
      action: input.action,
      targetKind: "file",
      fileCount: input.files.length,
      actorUserId: input.actorUserId,
      error,
    });
  }
};

export const recordFolderAccessBestEffort = async ({
  actorUserId,
  actorRole,
  folderId,
  action,
}: FolderAccessInput): Promise<void> => {
  try {
    await retrievalService.recordFolderAccess({
      actorUserId,
      actorRole,
      folderId,
      action,
    });
  } catch (error) {
    console.error("recent-tracking: failed to record folder access", {
      action,
      targetKind: "folder",
      targetId: folderId,
      actorUserId,
      error,
    });
  }
};
