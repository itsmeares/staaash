import { createFileRoute, notFound, redirect } from "@tanstack/react-router";

import { ApiError, isStorageBusy } from "@/lib/api";
import { lockedFilesQuery } from "@/src/workspace/locked/locked-client";
import { LockedFolder } from "@/src/workspace/locked/locked-folder";
import { WorkspaceLoading } from "@/src/workspace/workspace-loading";

function LockedFolderPage() {
  const { folderId } = Route.useParams();
  return (
    <LockedFolder currentPath={`/locked/f/${folderId}`} folderId={folderId} />
  );
}

/** Busy storage goes to the wait page, which opens the folder once ready. */
const pageFor = (error: unknown, folderId: string) => {
  if (isStorageBusy(error)) {
    return redirect({ to: "/files/storage-unavailable", search: { folderId } });
  }
  if (error instanceof ApiError && error.code === "FOLDER_NOT_FOUND") {
    return notFound();
  }
  return error;
};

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
      throw pageFor(error, folderId);
    }
  },
  pendingComponent: WorkspaceLoading,
  component: LockedFolderPage,
});
