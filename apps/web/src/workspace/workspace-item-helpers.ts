import { getItemVisual } from "@staaash/ui/item-visuals";
import type {
  FileListColumn,
  FileListItem,
} from "@/components/file-list/file-list";
import { formatBytes } from "@/lib/format-bytes";
import type { RetrievalItem } from "@/server/retrieval/types";
export type WorkspaceItemFilterType =
  | "all"
  | "archive"
  | "audio"
  | "folder"
  | "image"
  | "model"
  | "pdf"
  | "text"
  | "video";

export type WorkspaceItemFilterOption = {
  id: WorkspaceItemFilterType;
  label: string;
};

export type WorkspaceSortDirection = "asc" | "desc";

type WorkspaceTypeItem = {
  name?: string;
  kind: "file" | "folder";
  mimeType?: string | null;
};

type WorkspaceLocationItem = {
  name: string;
  pathLabel: string;
};

type WorkspaceSortableItem = {
  id: string;
  kind?: string;
  locationLabel: string;
  name: string;
  sizeBytes?: number;
};

export const WORKSPACE_ITEM_FILTERS: WorkspaceItemFilterOption[] = [
  { id: "all", label: "All" },
  { id: "folder", label: "Folders" },
  { id: "image", label: "Images" },
  { id: "video", label: "Videos" },
  { id: "audio", label: "Audio" },
  { id: "pdf", label: "PDFs" },
  { id: "text", label: "Docs" },
  { id: "model", label: "3D models" },
  { id: "archive", label: "Archives" },
];

export function getWorkspaceLocationLabel(item: WorkspaceLocationItem): string {
  const parts = item.pathLabel
    .split("/")
    .map((part) => part.trim())
    .filter(Boolean);
  const pathWithoutSelf =
    parts.at(-1) === item.name ? parts.slice(0, -1) : parts;
  const withoutRoot =
    pathWithoutSelf.length > 1 ? pathWithoutSelf.slice(1) : [];
  // The top folder is Files, or Locked for what is inside Locked.
  return withoutRoot.length > 0
    ? withoutRoot.join(" / ")
    : (pathWithoutSelf[0] ?? "Files");
}

/** Sorts a retrieval list by name, path, size, or else its own date. */
export const compareListItems =
  <T extends { name: string; locationLabel: string; sizeBytes?: number }>(
    sortKey: string,
    dateOf: (item: T) => string,
  ) =>
  (left: T, right: T) => {
    if (sortKey === "name")
      return compareWorkspaceStrings(left.name, right.name);
    if (sortKey === "path") {
      return compareWorkspaceStrings(left.locationLabel, right.locationLabel);
    }
    if (sortKey === "size")
      return (left.sizeBytes ?? -1) - (right.sizeBytes ?? -1);
    return new Date(dateOf(left)).getTime() - new Date(dateOf(right)).getTime();
  };

/** The fields every retrieval list (Recent, Favorites) shows for an item. */
export type WorkspaceListFields = {
  folderId?: string | null;
  href: string;
  id: string;
  kind: RetrievalItem["kind"];
  locationLabel: string;
  color?: string | null;
  mimeType?: string;
  name: string;
  parentId?: string | null;
  sizeBytes?: number;
  storageRevision?: number;
  contentMissing?: boolean;
  contentDamaged?: boolean;
  storageMutationStatus?: string;
  storageMutationId?: string;
};

export const toWorkspaceListFields = (
  item: RetrievalItem,
): WorkspaceListFields => ({
  href: item.href,
  id: item.id,
  kind: item.kind,
  locationLabel: getWorkspaceLocationLabel(item),
  name: item.name,
  storageMutationStatus: item.storageMutation?.status,
  storageMutationId: item.storageMutation?.id,
  ...(item.kind === "file"
    ? {
        folderId: item.folderId,
        mimeType: item.mimeType,
        sizeBytes: item.sizeBytes,
        storageRevision: item.storageRevision,
        contentMissing: item.contentMissing,
        contentDamaged: item.contentDamaged,
      }
    : { color: item.color ?? null, parentId: item.parentId }),
});

export function filterWorkspaceItems<T extends WorkspaceTypeItem>(
  items: T[],
  filterType: WorkspaceItemFilterType,
): T[] {
  if (filterType === "all") return items;
  return items.filter((item) => {
    const kind = getItemVisual(item.kind, item.mimeType, item.name).kind;
    return kind === filterType || (filterType === "text" && OFFICE.has(kind));
  });
}

// Office files have their own icons but stay under Docs.
const OFFICE = new Set(["document", "spreadsheet", "presentation"]);

export function formatWorkspaceFileSize(bytes?: number): string {
  return bytes == null ? "-" : formatBytes(bytes);
}

export function compareWorkspaceStrings(left: string, right: string): number {
  return left.localeCompare(right, undefined, {
    numeric: true,
    sensitivity: "base",
  });
}

export function sortWorkspaceItems<T extends WorkspaceSortableItem>(
  items: T[],
  sortDirection: WorkspaceSortDirection,
  comparePrimary: (left: T, right: T) => number,
  options: { includeKindTieBreak?: boolean } = {},
): T[] {
  const direction = sortDirection === "asc" ? 1 : -1;

  return [...items].sort((left, right) => {
    let delta = comparePrimary(left, right);

    if (delta === 0) {
      delta = compareWorkspaceStrings(left.name, right.name);
    }

    if (delta === 0 && options.includeKindTieBreak) {
      delta = (left.kind ?? "").localeCompare(right.kind ?? "");
    }

    if (delta === 0) {
      delta = left.id.localeCompare(right.id);
    }

    return delta * direction;
  });
}

/** The Size column every workspace list shows; folders leave it blank. */
export const sizeColumn = <
  T extends FileListItem & { data: { sizeBytes?: number } },
>(): FileListColumn<T> => ({
  key: "size",
  label: "Size",
  width: "6rem",
  align: "end",
  render: (item) =>
    item.kind === "folder" ? "" : formatWorkspaceFileSize(item.data.sizeBytes),
});

/** Where an item lives; narrow lists show it under the name instead. */
export const locationColumn = <
  T extends FileListItem & { data: { locationLabel: string } },
>(): FileListColumn<T> => ({
  key: "path",
  label: "Location",
  width: "minmax(0,0.8fr)",
  priority: "wide",
  sortable: true,
  render: (item) => item.data.locationLabel,
});
