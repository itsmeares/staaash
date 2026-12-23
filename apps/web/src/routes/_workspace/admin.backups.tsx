import { createFileRoute } from "@tanstack/react-router";

import { adminBackupsQuery } from "@/src/queries";
import { BackupsPage } from "@/src/workspace/admin/backups/backups-page";
import { WorkspaceLoading } from "@/src/workspace/workspace-loading";

export const Route = createFileRoute("/_workspace/admin/backups")({
  loader: ({ context }) =>
    context.queryClient.ensureQueryData(adminBackupsQuery),
  pendingComponent: WorkspaceLoading,
  component: BackupsPage,
});
