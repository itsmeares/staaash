import { createFileRoute } from "@tanstack/react-router";

import { lockedFilesQuery } from "@/src/workspace/locked/locked-client";
import { LockedFolder } from "@/src/workspace/locked/locked-folder";
import { WorkspaceLoading } from "@/src/workspace/workspace-loading";

function LockedPage() {
  const { locked } = Route.useRouteContext();
  return locked.rootId ? (
    <LockedFolder currentPath="/locked" folderId={locked.rootId} />
  ) : null;
}

export const Route = createFileRoute("/_workspace/locked/")({
  loader: ({ context: { queryClient, locked } }) =>
    locked.open && locked.rootId
      ? queryClient.ensureQueryData(lockedFilesQuery(locked.rootId))
      : null,
  pendingComponent: WorkspaceLoading,
  component: LockedPage,
});
