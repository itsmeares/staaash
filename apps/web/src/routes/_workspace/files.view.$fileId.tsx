import { useSuspenseQuery } from "@tanstack/react-query";
import { createFileRoute, notFound, redirect } from "@tanstack/react-router";

import { ApiError } from "@/lib/api";
import { viewerQuery } from "@/src/queries";
import { StandaloneViewer } from "@/src/workspace/files/standalone-viewer";
import { WorkspaceLoading } from "@/src/workspace/workspace-loading";

function ViewerPage() {
  const { fileId } = Route.useParams();
  const { data } = useSuspenseQuery(viewerQuery(fileId));
  return <StandaloneViewer {...data} />;
}

export const Route = createFileRoute("/_workspace/files/view/$fileId")({
  loader: async ({ context, params: { fileId } }) => {
    try {
      const data = await context.queryClient.ensureQueryData(
        viewerQuery(fileId),
      );
      if (data.backHref.startsWith("/locked")) {
        context.queryClient.removeQueries({
          queryKey: viewerQuery(fileId).queryKey,
        });
        throw redirect({ href: `/locked/view/${fileId}` });
      }
    } catch (error) {
      if (error instanceof ApiError && error.code === "LOCKED") {
        throw redirect({ href: `/locked/view/${fileId}` });
      }
      // Missing, someone else's, or not viewable all read as not found.
      if (error instanceof ApiError && error.status < 500) throw notFound();
      throw error;
    }
  },
  pendingComponent: WorkspaceLoading,
  component: ViewerPage,
});
