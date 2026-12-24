import { Check, CircleAlert, X } from "lucide-react";

import { ConfirmHost } from "@/components/confirm-dialog";
import { ItemIcon } from "@/components/file-list/file-list";
import { MiddleName } from "@/components/file-list/middle-name";
import type { ViewMode } from "@/components/view-toggle";
import { formatBytes } from "@/lib/format-bytes";
import { TransferCard } from "@/src/workspace/transfer-card";
import { sentPercent } from "@/src/workspace/transfer-rows";
import { ProgressRing, UploadThumb } from "@/src/workspace/upload-thumb";
import { Button } from "@staaash/ui/components/button";
import { cn } from "@staaash/ui/utils";

import type { Sender, SentFile } from "./use-sender";

function StatusMark({ row }: { row: SentFile }) {
  return row.status === "failed" ? (
    <CircleAlert aria-hidden className="size-5 text-destructive-foreground" />
  ) : row.status === "sent" ? (
    <Check aria-hidden className="size-5 text-success-foreground" />
  ) : (
    <ProgressRing value={sentPercent(row)} />
  );
}

function StatusText({
  row,
  canRetry,
  className,
}: {
  row: SentFile;
  canRetry: boolean;
  className?: string;
}) {
  return (
    <span
      className={cn(
        "text-label tabular-nums",
        row.status === "failed"
          ? "text-destructive-foreground"
          : "text-muted-foreground",
        className,
      )}
    >
      {row.status === "failed"
        ? // The button beside it already says it.
          canRetry
          ? row.error?.replace(/ Try again\.$/, "")
          : row.error
        : row.status === "sending"
          ? `${formatBytes(row.sentBytes)} of ${formatBytes(row.file.size)}`
          : row.status === "waiting"
            ? "Waiting"
            : "Sent"}
    </span>
  );
}

/** Try again on a failed file, and a way to stop or dismiss one. */
function useRowButtons(uploads: Sender["uploads"], row: SentFile) {
  const failed = row.status === "failed";
  const canRetry = failed && uploads.canRetry(row);
  return {
    canRetry,
    retry: canRetry ? (
      <Button
        size="xs"
        variant="outline"
        onClick={() => uploads.retry([row.key])}
      >
        Try again
      </Button>
    ) : null,
    stop: (variant: "media-close" | "ghost-muted") =>
      row.status === "sent" ? null : (
        <Button
          aria-label={`${failed ? "Remove" : "Stop"} ${row.name}`}
          size="icon-sm"
          variant={variant}
          onClick={() => uploads.stop([row.key])}
        >
          <X aria-hidden />
        </Button>
      ),
  };
}

/** What this link's visitor sends, in the corner like the drive's own. */
export function SendingCard({
  uploads,
  files,
  destination,
}: Pick<Sender, "uploads" | "files"> & { destination?: string }) {
  return (
    <>
      <TransferCard
        canRetry={uploads.canRetry}
        destination={destination}
        files={files}
        onCancel={uploads.stop}
        onClear={uploads.clear}
        onRetry={uploads.retry}
      />
      <ConfirmHost />
    </>
  );
}

// A long batch must not push the folder's own files off the screen.
const SENDING_CELLS = 6;

/** Files on their way into the open folder, as cells of its list. */
export function sendingCells({
  uploads,
  files,
  folderId,
  listedNames,
  view,
}: Pick<Sender, "uploads" | "files"> & {
  folderId: string;
  listedNames: Set<string>;
  view: ViewMode;
}) {
  const here = files.filter(
    (row) =>
      row.into === folderId &&
      // The folder's own list shows it from here on.
      !(row.status === "sent" && listedNames.has(row.name.split("/")[0]!)),
  );
  const shown = [
    ...here.filter((row) => row.status === "failed"),
    ...here.filter((row) => row.status !== "failed"),
  ].slice(0, SENDING_CELLS);
  const more = here.length - shown.length;
  const Cell = view === "grid" ? SendingTile : SendingLine;
  return [
    ...shown.map((row) => <Cell key={row.key} row={row} uploads={uploads} />),
    ...(more > 0
      ? [
          <p
            className={cn(
              "m-0 text-body text-muted-foreground tabular-nums",
              view === "grid" ? "p-3" : "flex min-h-11 items-center px-1.5",
            )}
            key="more"
          >
            {more.toLocaleString("en")} more waiting
          </p>,
        ]
      : []),
  ];
}

type CellProps = { uploads: Sender["uploads"]; row: SentFile };

function SendingTile({ uploads, row }: CellProps) {
  const { canRetry, retry, stop } = useRowButtons(uploads, row);
  return (
    <div
      aria-busy={row.status === "sending" || undefined}
      className="grid min-w-0 content-start gap-1.5 p-1.5"
    >
      <span className="relative block">
        {row.file.type.startsWith("image/") ? (
          <UploadThumb
            className="aspect-4/3 w-full rounded-lg opacity-35"
            file={row.file}
          />
        ) : (
          <span className="block aspect-4/3 w-full rounded-lg bg-muted" />
        )}
        <span className="absolute inset-0 grid place-items-center">
          {retry ?? (
            <span className="dark grid size-10 place-items-center rounded-full bg-black/65 [&_svg]:size-6">
              <StatusMark row={row} />
            </span>
          )}
        </span>
        <span className="absolute end-1.5 top-1.5">{stop("media-close")}</span>
      </span>
      <span className="flex min-w-0 items-start gap-2 px-1 pb-0.5 text-body">
        <span className="flex h-lh shrink-0 items-center">
          <ItemIcon
            className="size-5 [&_svg]:size-4"
            item={{ kind: "file", mimeType: row.file.type, name: row.name }}
          />
        </span>
        <MiddleName
          className="min-w-0 flex-1 font-medium"
          lines={3}
          name={row.name}
        />
      </span>
      <StatusText canRetry={canRetry} className="pr-1 pl-8" row={row} />
    </div>
  );
}

function SendingLine({ uploads, row }: CellProps) {
  const { canRetry, retry, stop } = useRowButtons(uploads, row);
  return (
    <div
      aria-busy={row.status === "sending" || undefined}
      className="flex min-h-11 items-center gap-2.5 rounded-lg px-1.5 py-1 text-body max-md:min-h-14"
    >
      <UploadThumb
        className="size-7 rounded-md max-sm:size-10 max-sm:rounded-lg"
        file={row.file}
      />
      <span className="grid min-w-0 flex-1 sm:flex sm:items-center sm:justify-between sm:gap-4">
        <MiddleName className="font-medium" name={row.name} />
        <StatusText canRetry={canRetry} row={row} />
      </span>
      {retry ?? <StatusMark row={row} />}
      {stop("ghost-muted")}
    </div>
  );
}
