import { useRef, useState } from "react";
import type { ShareAccess, ShareSenderName } from "@staaash/db/client";

import { confirmAction } from "@/components/confirm-dialog";
import type { Plain } from "@/lib/plain";
import type { ShareLinkSummary as ServerShareLinkSummary } from "@/server/sharing";
import type { ManagedShareView } from "@/server/sharing/mutation-response";
import { toast } from "@staaash/ui/components/toast";

export type ShareLinkSummary = Plain<ServerShareLinkSummary>;

/** A link as the share window shows it. */
export type ShareLink = Omit<ManagedShareView, "status" | "shareUrl"> & {
  shareUrl: string;
  status: ShareLinkSummary["status"];
};

type Patch = {
  access?: ShareAccess;
  label?: string | null;
  expiresAt?: string;
  downloadDisabled?: boolean;
  uploadTitle?: string;
  uploadNote?: string;
  senderName?: ShareSenderName;
  uploadLimitBytes?: number | null;
};

export type ShareTarget = {
  targetType: "file" | "folder";
  targetId: string;
};

const post = async (path: string, body: object) => {
  const response = await fetch(`/api/shares${path}`, {
    method: "POST",
    headers: { Accept: "application/json", "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = (await response.json().catch(() => ({}))) as {
    error?: string;
    share?: ManagedShareView;
  };
  if (!response.ok) throw new Error(data.error ?? "Something went wrong");
  return data.share;
};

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
    path: string,
    body: (link: ShareLink) => object,
  ) =>
    run(async () => {
      const link = latest.current.find((candidate) => candidate.id === id);
      if (!link) return null;
      const share = await post(path, body(link));
      if (!share) return null;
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
        const share = await post("", {
          mode: "add",
          targetType,
          [targetType === "file" ? "fileId" : "folderId"]: targetId,
          access,
        });
        if (!share?.shareUrl) return null;
        show([...latest.current, { ...share, shareUrl: share.shareUrl }]);
        return share.id;
      }),
    update: (id: string, patch: Patch) =>
      change(id, `/${id}/update`, ({ expiresAt, downloadDisabled }) => ({
        expiresAt,
        downloadDisabled,
        ...patch,
      })),
    setPassword: (id: string, password: string | null) =>
      change(id, `/${id}/password`, () =>
        password ? { password } : { clear: true },
      ),
    reissue: (id: string) =>
      change(id, "", () => ({ mode: "reissue", shareId: id })),
    turnOff: async (id: string) => {
      const ok = await confirmAction({
        title: "Turn off this link?",
        description: "Anyone who has it can't open it any more.",
        confirmLabel: "Turn off",
        destructive: true,
      });
      if (ok) await change(id, `/${id}/revoke`, () => ({}));
    },
    remove: (id: string) =>
      run(async () => {
        await post(`/${id}/delete`, {});
        show(latest.current.filter((link) => link.id !== id));
        onRemoved?.();
      }),
  };
}

export type ShareLinks = ReturnType<typeof useShareLinks>;
