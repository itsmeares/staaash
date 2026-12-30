import type { SearchMatchKind } from "@/server/types";
import type { StorageMutationState } from "@/server/storage-read-guard";

export type RetrievalItem =
  | {
      kind: "folder";
      id: string;
      name: string;
      pathLabel: string;
      href: string;
      modifiedAt: Date;
      deletedAt: Date | null;
      isFavorite: boolean;
      matchKind?: SearchMatchKind;
      parentId: string | null;
      color?: string | null;
      storageMutation?: StorageMutationState | null;
    }
  | {
      kind: "file";
      id: string;
      name: string;
      pathLabel: string;
      href: string;
      modifiedAt: Date;
      deletedAt: Date | null;
      isFavorite: boolean;
      matchKind?: SearchMatchKind;
      /** Words around the match, when only the file's text matched. */
      snippet?: string;
      folderId: string | null;
      mimeType: string;
      sizeBytes: number;
      storageRevision: number;
      contentMissing?: boolean;
      contentDamaged?: boolean;
      storageMutation?: StorageMutationState | null;
    };

export type FavoriteRetrievalItem = RetrievalItem & {
  favoritedAt: Date;
  quickAccessPinnedAt: Date | null;
};

export type FavoriteMutationResult = {
  kind: RetrievalItem["kind"];
  id: string;
  isFavorite: boolean;
  quickAccessPinnedAt?: Date | null;
};

/** What someone last did with an item; matches the RecentAction enum. */
export type RecentAction =
  | "opened"
  | "uploaded"
  | "created"
  | "renamed"
  | "moved"
  | "downloaded"
  | "trashed"
  | "restored"
  | "edited";

export type RecentRetrievalItem = RetrievalItem & {
  lastInteractedAt: Date;
  /** Empty for activity recorded before actions were kept. */
  lastAction: RecentAction | null;
};
