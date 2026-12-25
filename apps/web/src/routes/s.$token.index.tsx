import { useSuspenseQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";

import { shareQuery } from "@/src/queries";
import { SharePage } from "@/src/share/share-view";
import { throwIfStorageBusy } from "@/src/share/storage-busy";

function SharedRootPage() {
  const { token } = Route.useParams();
  const { data } = useSuspenseQuery(shareQuery(token));
  return <SharePage data={data} token={token} />;
}

export const Route = createFileRoute("/s/$token/")({
  loader: async ({ context, params: { token } }) => {
    try {
      await context.queryClient.ensureQueryData(shareQuery(token));
    } catch (error) {
      throwIfStorageBusy(error, token, `/s/${encodeURIComponent(token)}`);
      throw error;
    }
  },
  component: SharedRootPage,
});
