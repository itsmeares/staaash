import { ShortDate } from "@/components/time-provider";
import type { Plain } from "@/lib/plain";
import type { PublicShareView } from "@/server/sharing/public-view";

import { DropArea, DropCurtain, LinkNote } from "./add-files";
import { SendingList } from "./sending";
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
  const { uploads, rows, dragging, send, nameField } = useSender({
    token,
    asks: link.senderName,
  });
  const sent = rows.filter((row) => row.status === "sent").length;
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
        <span aria-live="polite" className="sr-only">
          {rows.length ? `${sent} of ${rows.length} files sent` : ""}
        </span>
        {rows.length ? <SendingList rows={rows} uploads={uploads} /> : null}
      </div>
      <p className="m-0 text-center text-label text-muted-foreground">
        Open until <ShortDate value={link.expiresAt} />
      </p>
      <DropCurtain dragging={dragging} />
    </ShareShell>
  );
}
