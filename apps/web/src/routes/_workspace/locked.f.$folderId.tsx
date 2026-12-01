import { createFileRoute, notFound, redirect } from "@tanstack/react-router";

import { ApiError } from "@/lib/api";
import { lockedFilesQuery } from "@/src/workspace/locked/locked-client";
import { LockedFolder } from "@/src/workspace/locked/locked-folder";
import { WorkspaceLoading } from "@/src/workspace/workspace-loading";

function LockedFolderPage() {
  const { folderId } = Route.useParams();
  return (
    <LockedFolder currentPath={`/locked/f/${folderId}`} folderId={folderId} />
  );
}

export const Route = createFileRoute("/_workspace/locked/f/$folderId")({
  loader: async ({
    context: { queryClient, locked },
    params: { folderId },
  }) => {
    if (!locked.open) return;
    try {
      const props = await queryClient.ensureQueryData(
        lockedFilesQuery(folderId),
      );
      if (props.listing.currentFolder.isLockedRoot) {
        throw redirect({ to: "/locked" });
      }
      // A folder outside Locked opens where it lives.
      if (!props.listing.currentFolder.locked) {
        throw redirect({ href: `/files/f/${folderId}` });
      }
    } catch (error) {
      if (error instanceof ApiError && error.code === "FOLDER_NOT_FOUND") {
        throw notFound();
      }
      throw error;
    }
  },
  pendingComponent: WorkspaceLoading,
  component: LockedFolderPage,
});
