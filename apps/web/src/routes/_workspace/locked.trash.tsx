import { useSuspenseQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";

import { lockedTrashQuery } from "@/src/workspace/locked/locked-client";
import { TrashView } from "@/src/workspace/trash/trash-view";
import { WorkspaceLoading } from "@/src/workspace/workspace-loading";

function LockedTrashPage() {
  const { data } = useSuspenseQuery(lockedTrashQuery);
  return (
    <TrashView
      items={data.items}
      locked
      retentionDays={data.retentionDays}
      total={data.total}
    />
  );
}

export const Route = createFileRoute("/_workspace/locked/trash")({
  loader: ({ context: { queryClient, locked } }) =>
    locked.open ? queryClient.ensureQueryData(lockedTrashQuery) : null,
  pendingComponent: WorkspaceLoading,
  component: LockedTrashPage,
});
