import { getDb } from "@staaash/db/client";

export const getFolderSizeBytes = async (folderId: string) => {
  const folder = await getDb()
    .selectFrom("Folder")
    .select(["treeSizeBytes", "deletedAt", "isFilesRoot", "ownerUserId"])
    .where("id", "=", folderId)
    .executeTakeFirst();
  if (!folder || folder.deletedAt) return 0;
  // Files never shows how much Locked holds.
  const locked = folder.isFilesRoot
    ? await getDb()
        .selectFrom("Folder")
        .select("treeSizeBytes")
        .where("ownerUserId", "=", folder.ownerUserId)
        .where("isLockedRoot", "=", true)
        .executeTakeFirst()
    : null;
  return Number(folder.treeSizeBytes - (locked?.treeSizeBytes ?? 0n));
};
