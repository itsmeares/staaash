import { folderAndParents } from "./path-labels";
import type { FileSummary, FolderSummary } from "./types";

export function isTrashFolderRoot(
  folder: FolderSummary,
  folders: Map<string, FolderSummary>,
) {
  if (!folder.deletedAt || folder.isFilesRoot) return false;
  const parent = folders.get(folder.parentId ?? "");
  return !(parent?.deletedAt && parent.trashEntryId === folder.trashEntryId);
}

export function hasTrashAncestor(
  file: FileSummary,
  folders: Map<string, FolderSummary>,
) {
  return [...folderAndParents(folders.get(file.folderId ?? ""), folders)].some(
    (folder) => folder.deletedAt && folder.trashEntryId === file.trashEntryId,
  );
}
