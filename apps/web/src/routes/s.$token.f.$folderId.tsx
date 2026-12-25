import { useSuspenseQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";

import { shareQuery } from "@/src/queries";
import { SharePage } from "@/src/share/share-view";
import { throwIfStorageBusy } from "@/src/share/storage-busy";

function SharedFolderPage() {
  const { token, folderId } = Route.useParams();
  const { data } = useSuspenseQuery(shareQuery(token, folderId));
  return <SharePage data={data} token={token} />;
}

export const Route = createFileRoute("/s/$token/f/$folderId")({
  loader: async ({ context, params: { token, folderId } }) => {
    try {
      await context.queryClient.ensureQueryData(shareQuery(token, folderId));
    } catch (error) {
      throwIfStorageBusy(
        error,
        token,
        `/s/${encodeURIComponent(token)}/f/${folderId}`,
        { folderId },
      );
      throw error;
    }
  },
  component: SharedFolderPage,
});
