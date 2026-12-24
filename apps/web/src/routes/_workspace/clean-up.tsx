import { createFileRoute } from "@tanstack/react-router";
import { z } from "zod";

import { settingsQuery } from "@/src/queries";
import { bigFilesQuery, duplicatesQuery } from "@/src/workspace/clean-up/data";
import { Overview } from "@/src/workspace/clean-up/overview";
import { Duplicates } from "@/src/workspace/clean-up/duplicates";
import { BiggestFiles } from "@/src/workspace/clean-up/biggest";
import { useCleanUp } from "@/src/workspace/clean-up/use-clean-up";
import { WorkspaceLoading } from "@/src/workspace/workspace-loading";

function CleanUpPage() {
  const { in: show } = Route.useSearch();
  const cleanUp = useCleanUp(show);
  if (!show) return <Overview cleanUp={cleanUp} />;
  if (show === "big") return <BiggestFiles cleanUp={cleanUp} />;
  return <Duplicates cleanUp={cleanUp} key={show} kept={show === "kept"} />;
}

export const Route = createFileRoute("/_workspace/clean-up")({
  validateSearch: z.object({
    in: z.enum(["duplicates", "kept", "big"]).optional().catch(undefined),
    /** The file shown on top of the page. */
    open: z.string().optional(),
  }),
  loader: async ({ context: { queryClient } }) => {
    await Promise.all([
      queryClient.ensureQueryData(duplicatesQuery),
      queryClient.ensureQueryData(bigFilesQuery("all")),
      queryClient.ensureQueryData(settingsQuery),
    ]);
  },
  pendingComponent: WorkspaceLoading,
  component: CleanUpPage,
});
