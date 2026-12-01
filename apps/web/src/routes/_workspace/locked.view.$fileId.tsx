import { useSuspenseQuery } from "@tanstack/react-query";
import { createFileRoute, notFound } from "@tanstack/react-router";

import { ApiError } from "@/lib/api";
import {
  isLockedError,
  lockedViewerQuery,
} from "@/src/workspace/locked/locked-client";
import { StandaloneViewer } from "@/src/workspace/files/standalone-viewer";
import { WorkspaceLoading } from "@/src/workspace/workspace-loading";

function LockedViewerPage() {
  const { fileId } = Route.useParams();
  const { data } = useSuspenseQuery(lockedViewerQuery(fileId));
  return <StandaloneViewer {...data} />;
}

export const Route = createFileRoute("/_workspace/locked/view/$fileId")({
  loader: async ({ context: { queryClient, locked }, params: { fileId } }) => {
    if (!locked.open) return;
    try {
      await queryClient.ensureQueryData(lockedViewerQuery(fileId));
    } catch (error) {
      if (isLockedError(error)) throw error;
      // Missing, someone else's, or not viewable all read as not found.
      if (error instanceof ApiError && error.status < 500) throw notFound();
      throw error;
    }
  },
  pendingComponent: WorkspaceLoading,
  component: LockedViewerPage,
});
