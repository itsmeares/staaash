import { useSuspenseQuery } from "@tanstack/react-query";
import { createFileRoute, Outlet } from "@tanstack/react-router";

import { lockedQuery } from "@/src/workspace/locked/locked-client";
import { LockedScreen } from "@/src/workspace/locked/locked-screen";
import { WorkspaceLoading } from "@/src/workspace/workspace-loading";

function LockedLayout() {
  const { data } = useSuspenseQuery(lockedQuery);
  return data.open ? <Outlet /> : <LockedScreen state={data} />;
}

export const Route = createFileRoute("/_workspace/locked")({
  // Asked on every visit: Locked may have closed since the last page.
  beforeLoad: async ({ context }) => ({
    locked: await context.queryClient.fetchQuery(lockedQuery),
  }),
  pendingComponent: WorkspaceLoading,
  component: LockedLayout,
});
