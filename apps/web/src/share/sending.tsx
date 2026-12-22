import { useEffect } from "react";
import { Check, CircleAlert, X } from "lucide-react";

import { ItemIcon } from "@/components/file-list/file-list";
import { MiddleName } from "@/components/file-list/middle-name";
import type { ViewMode } from "@/components/view-toggle";
import { formatBytes } from "@/lib/format-bytes";
import { ProgressRing, UploadThumb } from "@/src/workspace/transfers";
import { useMediaQuery } from "@/src/workspace/use-media-query";
import { Button } from "@staaash/ui/components/button";
import {
  Popover,
  PopoverPopup,
  PopoverTrigger,
} from "@staaash/ui/components/popover";
import { cn } from "@staaash/ui/utils";

import type { Sender, SentFile } from "./use-sender";

const count = (rows: SentFile[], status: SentFile["status"]) =>
  rows.filter((row) => row.status === status).length;

const files = (total: number) => `${total} ${total === 1 ? "file" : "files"}`;

const percentOf = (sent: number, total: number) =>
  total ? Math.round((sent / total) * 100) : 100;

function StatusMark({ row }: { row: SentFile }) {
  return row.status === "failed" ? (
    <CircleAlert aria-hidden className="size-5 text-destructive-foreground" />
  ) : row.status === "sent" ? (
    <Check aria-hidden className="size-5 text-success-foreground" />
  ) : (
    <ProgressRing value={percentOf(row.sentBytes, row.file.size)} />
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
  const canRetry = failed && uploads.canRetry(row.key);
  return {
    canRetry,
    retry: canRetry ? (
      <Button
        size="xs"
        variant="outline"
        onClick={() => uploads.retry(row.key)}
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
          onClick={() => uploads.stop(row.key)}
        >
          <X aria-hidden />
        </Button>
      ),
  };
}

function SendingRow({
  uploads,
  row,
}: {
  uploads: Sender["uploads"];
  row: SentFile;
}) {
  const { canRetry, retry, stop } = useRowButtons(uploads, row);
  return (
    <li className="flex min-h-14 items-center gap-3 border-t border-border py-2 first:border-t-0">
      <ItemIcon
        item={{ kind: "file", mimeType: row.file.type, name: row.name }}
      />
      <span className="grid min-w-0 flex-1 gap-0.5">
        <MiddleName className="text-body" name={row.name} />
        <StatusText canRetry={canRetry} row={row} />
      </span>
      <StatusMark row={row} />
      {retry}
      {stop("ghost-muted")}
    </li>
  );
}

export function SendingList({
  uploads,
  rows,
}: Pick<Sender, "uploads" | "rows">) {
  return (
    <ul aria-label="Your files" className="m-0 list-none p-0">
      {rows.map((row) => (
        <SendingRow key={row.key} row={row} uploads={uploads} />
      ))}
    </ul>
  );
}

const statusOf = (rows: SentFile[]) => {
  const failed = count(rows, "failed");
  const done = count(rows, "sent");
  const busy = rows.length - failed - done;
  const counted = rows.filter((row) => row.status !== "failed");
  const total = counted.reduce((sum, row) => sum + row.file.size, 0);
  const sent = counted.reduce((sum, row) => sum + row.sentBytes, 0);
  return {
    busy: busy > 0,
    failed: failed > 0,
    text: busy
      ? `Sending ${done + 1} of ${busy + done}`
      : failed
        ? `${files(failed)} not sent`
        : `${files(done)} sent`,
    bytes: `${formatBytes(sent)} of ${formatBytes(total)}`,
    percent: percentOf(sent, total),
  };
};
type Status = ReturnType<typeof statusOf>;

function OverallMark({ busy, failed, percent }: Status) {
  if (!busy)
    return failed ? (
      <CircleAlert
        aria-hidden
        className="size-4.5 text-destructive-foreground"
      />
    ) : (
      <Check aria-hidden className="size-4.5 text-success-foreground" />
    );
  return (
    <>
      <span className="relative">
        <ProgressRing value={percent} />
        {failed ? (
          <span
            aria-hidden
            className="absolute -top-0.5 -right-0.5 size-2 rounded-full bg-destructive ring-2 ring-background"
          />
        ) : null}
      </span>
      <span className="tabular-nums">{percent}%</span>
    </>
  );
}

function OverallProgress({ busy, text, bytes, percent }: Status) {
  return (
    <div className="grid gap-2 pb-1">
      <p className="m-0 flex items-baseline justify-between gap-3 text-body font-medium tabular-nums">
        {text}
        {busy ? (
          <span className="text-label font-normal text-muted-foreground">
            {bytes}
          </span>
        ) : null}
      </p>
      {busy ? (
        <span className="h-1.5 overflow-hidden rounded-full bg-foreground/10">
          <span
            className="block h-full rounded-full bg-primary transition-[width] duration-300 ease-out motion-reduce:transition-none"
            style={{ width: `${percent}%` }}
          />
        </span>
      ) : null}
    </div>
  );
}

/**
 * Everything being sent, behind one ring in the top bar like the drive's own
 * uploads. The folder shows each file's progress in its place.
 */
export function SendingButton({
  uploads,
  rows,
}: Pick<Sender, "uploads" | "rows">) {
  const phone = useMediaQuery("(max-width: 39.99rem)");
  const status = statusOf(rows);
  const { busy, text, percent } = status;
  const done = rows.length > 0 && !busy && !status.failed;
  useEffect(() => {
    if (!done) return;
    const timer = setTimeout(uploads.clearSent, 5000);
    return () => clearTimeout(timer);
  }, [done, uploads]);

  return (
    <>
      <span aria-live="polite" className="sr-only">
        {rows.length ? text : ""}
      </span>
      {rows.length ? (
        <Popover>
          <PopoverTrigger
            render={
              <Button
                aria-label={busy ? `${text}, ${percent}%` : text}
                size="sm"
                variant="ghost-muted"
              />
            }
          >
            <OverallMark {...status} />
          </PopoverTrigger>
          <PopoverPopup
            align="end"
            className={phone ? undefined : "w-96"}
            sheet={phone}
            side="bottom"
          >
            <div className="grid gap-1">
              <OverallProgress {...status} />
              <div className="max-h-[60dvh] overflow-y-auto">
                <SendingList rows={rows} uploads={uploads} />
              </div>
            </div>
          </PopoverPopup>
        </Popover>
      ) : null}
    </>
  );
}

// A long batch must not push the folder's own files off the screen.
const SENDING_CELLS = 6;

/** Files on their way into the open folder, as cells of its list. */
export function sendingCells({
  uploads,
  rows,
  folderId,
  listedNames,
  view,
}: Pick<Sender, "uploads" | "rows"> & {
  folderId: string;
  listedNames: Set<string>;
  view: ViewMode;
}) {
  const here = rows.filter(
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
  const Cell = view === "grid" ? SendingCard : SendingLine;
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

function SendingCard({ uploads, row }: CellProps) {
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
