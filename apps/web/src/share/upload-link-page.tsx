import { ShortDate } from "@/components/time-provider";
import type { Plain } from "@/lib/plain";
import type { PublicShareView } from "@/server/sharing/public-view";

import { DropArea, DropCurtain, LinkNote } from "./add-files";
import { SendingCard } from "./sending";
import { ShareShell } from "./share-shell";
import { useSender } from "./use-sender";

type UploadLink = Extract<Plain<PublicShareView>, { kind: "upload" }>;

/** An upload only link: a place to send files, and nothing of the folder. */
export function UploadLinkPage({
  link,
  token,
}: {
  link: UploadLink;
  token: string;
}) {
  const { uploads, files, dragging, send, nameField } = useSender({
    token,
    asks: link.senderName,
  });
  return (
    <ShareShell>
      <div className="grid gap-6 rounded-2xl border border-border bg-card p-5 sm:p-7">
        <div className="grid gap-1">
          <h1 className="m-0 font-heading text-2xl font-semibold break-words">
            {link.title}
          </h1>
          <LinkNote>{link.note}</LinkNote>
        </div>
        {nameField}
        <DropArea send={send} />
      </div>
      <p className="m-0 text-center text-label text-muted-foreground">
        Open until <ShortDate value={link.expiresAt} />
      </p>
      <SendingCard destination={link.title} files={files} uploads={uploads} />
      <DropCurtain dragging={dragging} />
    </ShareShell>
  );
}
