import { getFolderSizeBytes } from "@/server/files/folder-size";
import type { FilesListing } from "@/server/files/types";
import { getDb } from "@staaash/db/client";
import type { FilesActor } from "@/server/files/types";
import { sharingService } from "@/server/sharing/service";

/** Share links and favorites for a Files listing, as `FilesView` props. */
export async function loadFilesViewProps({
  actorUserId,
  actorRole,
  listing,
  baseUrl,
  showFolderPreviews,
}: {
  actorUserId: string;
  actorRole: FilesActor["actorRole"];
  listing: FilesListing;
  baseUrl: string;
  showFolderPreviews: boolean;
}) {
  const [shareLookup, favorites, folderSizeBytes, childSizes] =
    await Promise.all([
      sharingService.getFilesShareLookup({
        actorUserId,
        actorRole,
        currentFolderId: listing.currentFolder.id,
        childFolderIds: listing.childFolders.map((folder) => folder.id),
        fileIds: listing.files.map((file) => file.id),
        baseUrl,
      }),
      Promise.all([
        getDb()
          .selectFrom("FavoriteFile")
          .select("fileId")
          .where("userId", "=", actorUserId)
          .where(
            "fileId",
            "in",
            listing.files.map((file) => file.id),
          )
          .execute(),
        getDb()
          .selectFrom("FavoriteFolder")
          .select("folderId")
          .where("userId", "=", actorUserId)
          .where(
            "folderId",
            "in",
            listing.childFolders.map((folder) => folder.id),
          )
          .execute(),
      ]),
      getFolderSizeBytes(listing.currentFolder.id),
      getDb()
        .selectFrom("Folder")
        .select(["id", "treeSizeBytes"])
        .where("ownerUserId", "=", actorUserId)
        .where("deletedAt", "is", null)
        .where(
          "id",
          "in",
          listing.childFolders.map((folder) => folder.id),
        )
        .execute(),
    ]);

  const sizesById = new Map(
    childSizes.map((folder) => [folder.id, Number(folder.treeSizeBytes)]),
  );
  return {
    listing: {
      ...listing,
      childFolders: listing.childFolders.map((folder) => ({
        ...folder,
        sizeBytes: sizesById.get(folder.id) ?? null,
      })),
    },
    shareLookup,
    showFolderPreviews,
    favoriteFileIds: favorites[0].map((item) => item.fileId),
    favoriteFolderIds: favorites[1].map((item) => item.folderId),
    folderSizeBytes,
  };
}
