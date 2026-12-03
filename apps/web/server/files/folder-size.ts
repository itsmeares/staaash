import { getPrisma } from "@staaash/db/client";

export const getFolderSizeBytes = async (folderId: string) => {
  const folder = await getPrisma().folder.findUnique({
    where: { id: folderId },
    select: {
      treeSizeBytes: true,
      deletedAt: true,
      isFilesRoot: true,
      ownerUserId: true,
    },
  });
  if (!folder || folder.deletedAt) return 0;
  // Files never shows how much Locked holds.
  const locked = folder.isFilesRoot
    ? await getPrisma().folder.findFirst({
        where: { ownerUserId: folder.ownerUserId, isLockedRoot: true },
        select: { treeSizeBytes: true },
      })
    : null;
  return Number(folder.treeSizeBytes - (locked?.treeSizeBytes ?? 0n));
};
