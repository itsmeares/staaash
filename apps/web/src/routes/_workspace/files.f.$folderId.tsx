import { useSuspenseQuery } from "@tanstack/react-query";
import { createFileRoute, notFound, redirect } from "@tanstack/react-router";

import { ApiError, isStorageBusy } from "@/lib/api";
import { filesQuery } from "@/src/queries";
import { FilesView } from "@/src/workspace/files/files-view";
import { WorkspaceLoading } from "@/src/workspace/workspace-loading";

function FolderPage() {
  const { folderId } = Route.useParams();
  const { data } = useSuspenseQuery(filesQuery(folderId));
  // A new key per folder, so the last folder's rows and selection never show
  // under the new folder's name while it loads.
  return (
    <FilesView key={folderId} {...data} currentPath={`/files/f/${folderId}`} />
  );
}

export const Route = createFileRoute("/_workspace/files/f/$folderId")({
  /**
   * The folder's listing, or the page that fits why it can't be shown:
   * storage busy, missing, or someone else's (which reads as missing).
   */
  // Redirects for missing, trashed, and unavailable folders before loading.
  // fallow-ignore-next-line complexity
  loader: async ({ context, params: { folderId } }) => {
    try {
      // Cached listings are reused, but not after a change marked them
      // stale: a folder moved into Locked must not open from an old listing.
      const props = await context.queryClient.fetchQuery({
        ...filesQuery(folderId),
        staleTime: Infinity,
      });
      if (props.listing.currentFolder.isFilesRoot) {
        throw redirect({ to: "/files" });
      }
      if (props.listing.currentFolder.locked) {
        // Locked's pages keep what they load apart, so Lock can forget it.
        context.queryClient.removeQueries({
          queryKey: filesQuery(folderId).queryKey,
        });
        throw redirect({ href: `/locked/f/${folderId}` });
      }
    } catch (error) {
      if (!(error instanceof ApiError)) throw error;
      if (error.code === "LOCKED") {
        throw redirect({ href: `/locked/f/${folderId}` });
      }
      if (isStorageBusy(error)) {
        throw redirect({
          to: "/files/storage-unavailable",
          search: { folderId },
        });
      }
      if (error.code === "FOLDER_NOT_FOUND") {
        throw notFound();
      }
      throw redirect({
        href: `/files?error=${encodeURIComponent(error.message)}`,
      });
    }
  },
  pendingComponent: WorkspaceLoading,
  component: FolderPage,
});
