import { useSuspenseQuery } from "@tanstack/react-query";
import type { ReactNode } from "react";

import { AppLink } from "@/components/app-link";
import { shellQuery } from "@/src/queries";
import { Button } from "@staaash/ui/components/button";
import {
  Popover,
  PopoverDescription,
  PopoverPopup,
  PopoverTitle,
  PopoverTrigger,
} from "@staaash/ui/components/popover";
import { toast } from "@staaash/ui/components/toast";
import { cn } from "@staaash/ui/utils";

export function StorageRecoveryHelp({
  mutationId,
  canAdmin,
}: {
  mutationId?: string;
  canAdmin: boolean;
}) {
  return (
    <div className="grid gap-3 text-body">
      <p className="m-0 text-muted-foreground">
        Staaash stopped this change to avoid risking your files. An
        administrator needs to review it.
      </p>
      {mutationId ? (
        <p className="m-0 text-label break-all text-muted-foreground">
          Reference: <code>{mutationId}</code>
        </p>
      ) : null}
      {canAdmin ? (
        <Button
          size="sm"
          variant="outline"
          render={
            <AppLink
              href={
                mutationId
                  ? `/admin/maintenance/changes/${encodeURIComponent(mutationId)}`
                  : "/admin/maintenance/changes"
              }
            />
          }
        >
          Review this change
        </Button>
      ) : (
        <p className="m-0 text-muted-foreground">
          Contact the instance owner and give them this reference.
        </p>
      )}
    </div>
  );
}

/** A row's second line that opens an explanation. */
function RowStatus({
  label,
  title,
  className,
  children,
}: {
  label: string;
  title: string;
  className?: string;
  children: ReactNode;
}) {
  return (
    <span
      onClick={(event) => event.stopPropagation()}
      onPointerDown={(event) => event.stopPropagation()}
      onKeyDown={(event) => event.stopPropagation()}
    >
      <Popover>
        {/* Plain text, so it sits in the row's second line like the
            other status labels. */}
        <PopoverTrigger
          aria-disabled={false}
          className={cn(
            "cursor-pointer underline decoration-dotted underline-offset-2 hover:text-foreground",
            className,
          )}
        >
          {label}
        </PopoverTrigger>
        <PopoverPopup className="w-80" align="start">
          <div className="grid gap-3">
            <PopoverTitle>{title}</PopoverTitle>
            <PopoverDescription render={<div />}>{children}</PopoverDescription>
          </div>
        </PopoverPopup>
      </Popover>
    </span>
  );
}

function StorageRecoveryStatus({ mutationId }: { mutationId?: string }) {
  const { info } = useSuspenseQuery(shellQuery).data;
  return (
    <RowStatus label="Needs a storage check" title="Storage needs a check">
      <StorageRecoveryHelp mutationId={mutationId} canAdmin={info.canAdmin} />
    </RowStatus>
  );
}

/** Nothing in the selection has content to download or move. */
export const onlyLost = (items: Array<{ contentMissing?: boolean }>) =>
  items.length > 0 && items.every((item) => item.contentMissing);

export const showContentMissing = () =>
  toast.error("This file's content is missing", {
    description: "Upload the file again to bring it back.",
  });

type ContentState = { contentMissing?: boolean; contentDamaged?: boolean };

/** What a file row says when its content is gone or damaged. */
export const contentNotice = (
  { contentMissing, contentDamaged }: ContentState,
  inTrash = false,
) =>
  contentMissing ? (
    <RowStatus
      className="text-destructive-foreground"
      label="Content missing"
      title="This file's content is missing"
    >
      <div className="grid gap-3 text-body text-muted-foreground">
        <p className="m-0">
          {inTrash
            ? "Its data is gone from the server's disk. To bring it back, restore it, then upload the same file to its folder."
            : "Its data is gone from the server's disk. Upload the same file to its folder to bring it back. Its links and older versions stay."}
        </p>
        <p className="m-0">
          If many files say this, check the disk before you delete any.
        </p>
      </div>
    </RowStatus>
  ) : contentDamaged ? (
    <RowStatus
      className="text-destructive-foreground"
      label="Damaged"
      title="This file is damaged"
    >
      <div className="grid gap-3 text-body text-muted-foreground">
        <p className="m-0">
          Its data changed on the server&apos;s disk. It may still open, and you
          can download it as it is.
        </p>
        <p className="m-0">
          {inTrash
            ? "To repair it, restore it, then upload a good copy to its folder and choose Replace."
            : "To repair it, upload a good copy to its folder and choose Replace."}
        </p>
        <p className="m-0">If many files say this, check the disk.</p>
      </div>
    </RowStatus>
  ) : null;

export const contentNoticeText = (item: ContentState) =>
  item.contentMissing
    ? "Content missing"
    : item.contentDamaged
      ? "Damaged"
      : null;

export const blockedLabel = (status?: string, mutationId?: string) =>
  status ? (
    status === "recovery_required" ? (
      <StorageRecoveryStatus mutationId={mutationId} />
    ) : (
      "Finishing storage operation"
    )
  ) : null;
