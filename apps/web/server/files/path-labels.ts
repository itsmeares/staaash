import type { FileSummary, FolderSummary } from "./types";

/** What people see in place of that name. */
export const LOCKED_LABEL = "Locked";

/** Locked has its own pages, so its folders and files open there. */
export const folderHref = (
  folder: Pick<FolderSummary, "id" | "isFilesRoot" | "isLockedRoot" | "locked">,
) => {
  if (folder.isFilesRoot) return "/files";
  if (folder.isLockedRoot) return "/locked";
  return `${folder.locked ? "/locked" : "/files"}/f/${folder.id}`;
};

export const fileViewHref = (file: Pick<FileSummary, "id" | "locked">) =>
  `${file.locked ? "/locked" : "/files"}/view/${file.id}`;

export const buildFolderMap = (folders: FolderSummary[]) =>
  new Map(folders.map((folder) => [folder.id, folder]));

/** This folder and every one above it, as far as the map goes. */
export function* folderAndParents(
  folder: FolderSummary | undefined,
  folderMap: Map<string, FolderSummary>,
) {
  const seen = new Set<string>();
  let current = folder;
  while (current && !seen.has(current.id)) {
    seen.add(current.id);
    yield current;
    current = folderMap.get(current.parentId ?? "");
  }
}

export const buildFolderPathLabel = ({
  folder,
  folderMap,
  filesRoot,
}: {
  folder: FolderSummary;
  folderMap: Map<string, FolderSummary>;
  filesRoot: FolderSummary;
}) => {
  const names: string[] = [];
  let reachedRoot = false;

  for (const current of folderAndParents(folder, folderMap)) {
    if (current.isLockedRoot) {
      names.unshift(LOCKED_LABEL);
      reachedRoot = true;
      break;
    }
    names.unshift(current.name);

    if (current.id === filesRoot.id) {
      reachedRoot = true;
      break;
    }
  }

  if (!reachedRoot) {
    names.unshift(folder.locked ? LOCKED_LABEL : filesRoot.name);
  }

  return names.join(" / ");
};

export const buildFilePathLabel = ({
  file,
  folderMap,
  filesRoot,
}: {
  file: FileSummary;
  folderMap: Map<string, FolderSummary>;
  filesRoot: FolderSummary;
}) => {
  const parent =
    file.folderId && folderMap.has(file.folderId)
      ? folderMap.get(file.folderId)
      : filesRoot;
  const folderPath = parent
    ? buildFolderPathLabel({
        folder: parent,
        folderMap,
        filesRoot,
      })
    : filesRoot.name;

  return `${folderPath} / ${file.name}`;
};
