import type { InferRequestType } from "hono/client";
import { useRef, useState } from "react";
import type { ShareAccess } from "@staaash/db/client";

import { confirmAction } from "@/components/confirm-dialog";
import { api, read } from "@/lib/api";
import type { Plain } from "@/lib/plain";
import type { ShareLinkSummary as ServerShareLinkSummary } from "@/server/sharing/types";
import type { ManagedShareView } from "@/server/sharing/mutation-response";
import { toast } from "@staaash/ui/components/toast";

export type ShareLinkSummary = Plain<ServerShareLinkSummary>;

/** A link as the share window shows it. */
export type ShareLink = Omit<ManagedShareView, "status" | "shareUrl"> & {
  shareUrl: string;
  status: ShareLinkSummary["status"];
};

type Patch = Partial<
  InferRequestType<
    (typeof api.api.shares)[":shareId"]["update"]["$post"]
  >["json"]
>;

export type ShareTarget = {
  targetType: "file" | "folder";
  targetId: string;
};

const shares = api.api.shares;

/** Every link of one file or folder, and what the share window does to them. */
export function useShareLinks(
  { targetType, targetId }: ShareTarget,
  initialShares: ShareLinkSummary[],
  onRemoved?: () => void,
) {
  const [links, setLinks] = useState<ShareLink[]>(initialShares);
  const [pending, setPending] = useState(0);
  const latest = useRef(links);
  const queue = useRef<Promise<unknown>>(Promise.resolve());

  const show = (next: ShareLink[]) => {
    latest.current = next;
    setLinks(next);
  };
  // One change at a time: leaving a text field and pressing a switch are two
  // changes at once, and the second must start from what the first left.
  const run = <T>(work: () => Promise<T>) => {
    setPending((count) => count + 1);
    const result = queue.current
      .then(work)
      .catch((error: unknown) => {
        toast.error(
          error instanceof Error ? error.message : "Something went wrong",
        );
        return null;
      })
      .finally(() => setPending((count) => count - 1));
    queue.current = result;
    return result;
  };
  const change = (
    id: string,
    send: (link: ShareLink) => Promise<{ share: ManagedShareView }>,
  ) =>
    run(async () => {
      const link = latest.current.find((candidate) => candidate.id === id);
      if (!link) return null;
      const { share } = await send(link);
      const changed = { ...share, shareUrl: share.shareUrl ?? link.shareUrl };
      show(latest.current.map((other) => (other.id === id ? changed : other)));
      return changed;
    });

  return {
    links,
    busy: pending > 0,
    folder: targetType === "folder",
    add: (access: ShareAccess) =>
      run(async () => {
        const { share } = await read(
          shares.$post({
            json: {
              mode: "add",
              targetType,
              [targetType === "file" ? "fileId" : "folderId"]: targetId,
              access,
            },
          }),
        );
        if (!share.shareUrl) return null;
        show([...latest.current, { ...share, shareUrl: share.shareUrl }]);
        return share.id;
      }),
    update: (id: string, patch: Patch) =>
      change(id, ({ expiresAt, downloadDisabled }) =>
        read(
          shares[":shareId"].update.$post({
            param: { shareId: id },
            json: { expiresAt, downloadDisabled, ...patch },
          }),
        ),
      ),
    setPassword: (id: string, password: string | null) =>
      change(id, () =>
        read(
          shares[":shareId"].password.$post({
            param: { shareId: id },
            json: password ? { password } : { clear: true },
          }),
        ),
      ),
    reissue: (id: string) =>
      change(id, () =>
        read(shares.$post({ json: { mode: "reissue", shareId: id } })),
      ),
    turnOff: async (id: string) => {
      const ok = await confirmAction({
        title: "Turn off this link?",
        description: "Anyone who has it can't open it any more.",
        confirmLabel: "Turn off",
        destructive: true,
      });
      if (ok)
        await change(id, () =>
          read(shares[":shareId"].revoke.$post({ param: { shareId: id } })),
        );
    },
    remove: (id: string) =>
      run(async () => {
        await read(shares[":shareId"].delete.$post({ param: { shareId: id } }));
        show(latest.current.filter((link) => link.id !== id));
        onRemoved?.();
      }),
  };
}

export type ShareLinks = ReturnType<typeof useShareLinks>;
