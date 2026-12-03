import { appPath } from "@/lib/app-path";
import { redirect } from "@tanstack/react-router";

import { isStorageBusy } from "@/lib/api";

/**
 * A shared item in the middle of a storage change goes to the server's
 * "finishing" page, which checks again and sends the visitor back.
 */
export const throwIfStorageBusy = (
  error: unknown,
  token: string,
  returnTo: string,
  target: { fileId?: string; folderId?: string } = {},
) => {
  if (!isStorageBusy(error)) return;
  const query = new URLSearchParams({ ...target, returnTo });
  throw redirect({
    href: appPath(
      `/s/${encodeURIComponent(token)}/storage-unavailable?${query}`,
    ),
    reloadDocument: true,
  });
};
