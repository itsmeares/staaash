import { useSuspenseQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";

import { sharedFileQuery } from "@/src/queries";
import { SharePage } from "@/src/share/share-view";
import { throwIfStorageBusy } from "@/src/share/storage-busy";

function SharedFilePage() {
  const { token, fileId } = Route.useParams();
  const { data } = useSuspenseQuery(sharedFileQuery(token, fileId));
  return <SharePage data={data} startFileId={fileId} token={token} />;
}

export const Route = createFileRoute("/s/$token/files/$fileId")({
  loader: async ({ context, params: { token, fileId } }) => {
    try {
      await context.queryClient.ensureQueryData(sharedFileQuery(token, fileId));
    } catch (error) {
      throwIfStorageBusy(
        error,
        token,
        `/s/${encodeURIComponent(token)}/files/${fileId}`,
        { fileId },
      );
      throw error;
    }
  },
  component: SharedFilePage,
});
