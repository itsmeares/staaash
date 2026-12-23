import { canHaveThumbnail } from "@staaash/config/media-types";
import type { FileSummary } from "@/server/files/types";
import type { ViewerFile } from "@/components/file-list/media-viewer";

// Runs on the server and in the browser, so it only needs these fields.
type ViewableFile = Pick<
  FileSummary,
  | "id"
  | "name"
  | "mimeType"
  | "viewerKind"
  | "storageMutation"
  | "storageRevision"
  | "folderId"
  | "contentMissing"
> & { locked?: boolean };
type FolderItems = Array<
  { id: string } & ({ kind: "file"; data: ViewableFile } | { kind: "folder" })
>;

/**
 * Replace and version restore keep the file id, and a browser reuses a picture
 * it already loaded from the same address without asking again. The revision
 * changes with the content, so new bytes always get a new address.
 */
export const privateFileUrl = (
  file: { id: string; storageRevision?: number },
  part: "content" | "thumbnail",
) => `/api/files/files/${file.id}/${part}?v=${file.storageRevision ?? 0}`;

export const privateViewerFiles = (files: ViewableFile[]): ViewerFile[] =>
  files.flatMap((file) =>
    file.viewerKind && !file.storageMutation && !file.contentMissing
      ? [
          {
            id: file.id,
            name: file.name,
            mimeType: file.mimeType,
            viewerKind: file.viewerKind,
            contentUrl: privateFileUrl(file, "content"),
            storageRevision: file.storageRevision ?? 0,
            folderId: file.folderId,
            locked: file.locked,
            thumbnailUrl: canHaveThumbnail(file.mimeType, file.name)
              ? privateFileUrl(file, "thumbnail")
              : null,
          },
        ]
      : [],
  );

const batchViewerFiles = (items: FolderItems, excluded: Set<string>) =>
  privateViewerFiles(
    items.flatMap((item) =>
      item.kind === "file" && !excluded.has(item.id) ? [item.data] : [],
    ),
  );

export async function nextLoadedViewer<Items extends FolderItems>(
  index: number,
  items: Items,
  total: number,
  excluded: Set<string>,
  load: () => Promise<Items>,
) {
  let files = batchViewerFiles(items, excluded);
  while (!files[index] && items.length < total) {
    const next = await load();
    if (next.length <= items.length) break;
    items = next;
    files = batchViewerFiles(items, excluded);
  }
  return files[index];
}
