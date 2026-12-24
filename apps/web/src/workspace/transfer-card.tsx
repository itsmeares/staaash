import { ChevronDown, ChevronUp, Clock, Download, X } from "lucide-react";
import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";

import { confirmAction } from "@/components/confirm-dialog";
import { ItemIcon } from "@/components/file-list/file-list";
import { MiddleName } from "@/components/file-list/middle-name";
import { formatBytes } from "@/lib/format-bytes";
import {
  countFiles,
  headline,
  refillPlaces,
  summarize,
  timeLeft,
  type TransferFile,
  type TransferSummary,
} from "@/lib/transfers/transfer-list";
import type { UnfinishedUpload } from "@/lib/transfers/unfinished-uploads";
import { Button } from "@staaash/ui/components/button";
import { cn } from "@staaash/ui/utils";

import {
  downloadAction,
  DownloadButton,
  downloadNote,
  DownloadRow,
  summarizeDownloads,
  useDesktopDownloads,
} from "./desktop-downloads";
import {
  FailedRow,
  OpenedFiles,
  percentOf,
  Place,
  Row,
  RowIcon,
  type RowActions,
} from "./transfer-rows";
import { ProgressRing, UploadThumb } from "./upload-thumb";
import {
  useAwakePhone,
  useConnectionDown,
  useLeaveWarning,
  useTabTitle,
  useUploadSpeed,
} from "./use-transfer-effects";
import type { ZipDownload } from "./use-zip-downloads";

const CLOSES_AFTER_MS = 8_000;

// Whether the list is open, kept here so a selection bar can fold it.
let open = false;
const openListeners = new Set<() => void>();
const setOpen = (next: boolean) => {
  open = next;
  for (const listener of openListeners) listener();
};
const useOpen = () =>
  useSyncExternalStore(
    (listener) => {
      openListeners.add(listener);
      return () => openListeners.delete(listener);
    },
    () => open,
    () => false,
  );

/** On smaller screens an open card would sit under the bar for a selection. */
export const foldTransferCard = () => {
  if (window.matchMedia("(width < 80rem)").matches) setOpen(false);
};

function Bar({
  value,
  paused,
  label,
}: {
  value: number;
  paused: boolean;
  label: string;
}) {
  return (
    <span
      aria-label={label}
      aria-valuemax={100}
      aria-valuemin={0}
      aria-valuenow={value}
      className="absolute inset-x-0 bottom-0 block h-1 overflow-hidden bg-foreground/10"
      role="progressbar"
    >
      <span
        className={cn(
          "block h-full transition-[width,background-color] duration-300 ease-out motion-reduce:transition-none",
          paused ? "bg-muted-foreground" : "bg-primary",
        )}
        style={{ width: `${value}%` }}
      />
    </span>
  );
}

const zipTitle = ({ fileCount }: ZipDownload) =>
  fileCount ? `Packing ${countFiles(fileCount)}` : "Packing a zip";

const zipNote = ({ processedBytes, totalBytes, started }: ZipDownload) => {
  if (started) return totalBytes ? formatBytes(totalBytes) : "In your browser";
  if (processedBytes === undefined || !totalBytes) return "Getting ready";
  if (processedBytes >= totalBytes) return "Almost done";
  return `${formatBytes(processedBytes)} of ${formatBytes(totalBytes)}`;
};

/** A folder or selection being packed for download, in a place of its own. */
function ZipRow({ zip, onCancel }: { zip: ZipDownload; onCancel: () => void }) {
  return (
    <Row
      icon={
        <RowIcon>
          <Download aria-hidden />
        </RowIcon>
      }
      note={zipNote(zip)}
      title={
        <span className="truncate text-body">
          {zip.started ? "Download started" : zipTitle(zip)}
        </span>
      }
    >
      <ProgressRing
        value={
          zip.started
            ? 100
            : percentOf(zip.processedBytes ?? 0, zip.totalBytes ?? 1)
        }
      />
      <Button
        aria-label={`Cancel ${zipTitle(zip).toLowerCase()}`}
        className={cn(zip.started && "invisible")}
        size="icon-xs"
        variant="ghost-muted"
        onClick={onCancel}
      >
        <X aria-hidden />
      </Button>
    </Row>
  );
}

function UnfinishedRow({
  item,
  onForget,
}: {
  item: UnfinishedUpload;
  onForget: () => void;
}) {
  return (
    <Row
      icon={
        <RowIcon>
          <ItemIcon item={{ kind: "file", mimeType: null, name: item.name }} />
        </RowIcon>
      }
      note="Didn't finish. Pick it again to resume."
      title={<MiddleName className="text-body" name={item.name} />}
    >
      <Button
        aria-label={`Forget ${item.name}`}
        size="icon-xs"
        variant="ghost-muted"
        onClick={onForget}
      >
        <X aria-hidden />
      </Button>
    </Row>
  );
}

/** The one dropped folder every file belongs to, when there is just one. */
const sharedTop = (files: TransferFile[]) => {
  const top = files[0]?.name.split("/")[0];
  return files[0]?.name.includes("/") &&
    files.every((file) => file.name.startsWith(`${top}/`))
    ? top
    : undefined;
};

/** Keeps each place's file from one update to the next. */
const usePlaces = (files: TransferFile[], byKey: Map<string, TransferFile>) => {
  const places = useRef<string[]>([]);
  places.current = useMemo(() => refillPlaces(places.current, files), [files]);
  return places.current.flatMap((key) => byKey.get(key) ?? []);
};

/**
 * The open list. It keeps one height for the whole batch: files change inside
 * their places, and a folder or failures take a place instead of adding one.
 * Only the person opening a part of it makes it taller.
 */
// Failed, moving and waiting files, a folder, and parts that open.
// fallow-ignore-next-line complexity
function FileRows({
  files,
  summary,
  speed,
  extraRows,
  onCancelAll,
  ...actions
}: {
  files: TransferFile[];
  summary: TransferSummary;
  speed: number;
  /** Rows of other kinds that take a place. */
  extraRows: number;
  onCancelAll: () => void;
} & RowActions) {
  const [opened, setOpened] = useState<"failed" | "waiting" | null>(null);
  const { failed, sending, waiting, busy, sent, count, sentBytes, totalBytes } =
    summary;
  const byKey = useMemo(
    () => new Map(files.map((file) => [file.key, file])),
    [files],
  );
  const places = usePlaces(files, byKey);
  const folder = useMemo(() => sharedTop(files), [files]);
  const free = Math.max(
    1,
    places.length - extraRows - (folder ? 1 : 0) - (failed.length ? 1 : 0),
  );
  const shown = places.slice(0, free);
  const later = [...sending, ...waiting].filter(
    (file) => !shown.includes(file),
  );
  const toggle = (part: "failed" | "waiting") =>
    setOpened(opened === part ? null : part);
  return (
    <>
      <p className="m-0 flex h-8 items-center justify-between gap-3 text-label text-muted-foreground tabular-nums">
        {formatBytes(sentBytes)} of {formatBytes(totalBytes)}
        {busy && speed > 0 ? ` at ${formatBytes(speed)}/s` : ""}
        {busy ? (
          <Button
            className="ms-auto"
            size="xs"
            variant="ghost-muted"
            onClick={onCancelAll}
          >
            Cancel all
          </Button>
        ) : null}
      </p>
      {failed.length ? (
        <FailedRow
          {...actions}
          failed={failed}
          open={opened === "failed"}
          onOpen={() => toggle("failed")}
        />
      ) : null}
      {opened === "failed" && failed.length ? (
        <OpenedFiles
          {...actions}
          className="max-h-[min(15rem,30dvh)]"
          files={failed}
        />
      ) : null}
      {folder ? (
        <Row
          icon={
            <RowIcon>
              <ItemIcon
                item={{ kind: "folder", mimeType: null, name: folder }}
              />
            </RowIcon>
          }
          note={`${sent.length.toLocaleString("en")} of ${countFiles(files.length)}`}
          title={<MiddleName className="text-body font-medium" name={folder} />}
        />
      ) : null}
      <div className={cn(folder && "ms-4.5 border-s border-border ps-3")}>
        {shown.map((file, place) => (
          <Place {...actions} byKey={byKey} file={file} key={place} />
        ))}
      </div>
      {count > shown.length ? (
        <div className="flex h-10 items-center gap-2.5">
          <span className="grid w-9 shrink-0 place-items-center">
            <Clock aria-hidden className="size-4 text-muted-foreground" />
          </span>
          <span className="min-w-0 flex-1 text-body text-muted-foreground tabular-nums">
            {later.length ? later.length.toLocaleString("en") : "None"} waiting
          </span>
          {later.length ? (
            <Button
              aria-expanded={opened === "waiting"}
              size="xs"
              variant="ghost"
              onClick={() => toggle("waiting")}
            >
              {opened === "waiting" ? "Hide" : "Show"}
            </Button>
          ) : null}
        </div>
      ) : null}
      {opened === "waiting" && later.length ? (
        <OpenedFiles
          {...actions}
          className="h-[min(15rem,30dvh)]"
          files={later}
        />
      ) : null}
    </>
  );
}

type Now = {
  title: string;
  note: string;
  picture: ReactNode;
  /** Null while there is something to wait for but no number for it. */
  percent?: number | null;
};

const waitingNote = (
  { sentBytes, totalBytes }: TransferSummary,
  speed: number,
  offline: boolean,
) => {
  if (offline) return "Waiting for connection";
  if (sentBytes >= totalBytes) return "Almost done";
  return speed > 0
    ? timeLeft((totalBytes - sentBytes) / speed)
    : `${formatBytes(sentBytes)} of ${formatBytes(totalBytes)}`;
};

const iconPicture = (icon: ReactNode) => (
  <span className="grid size-11 shrink-0 place-items-center rounded-lg bg-hover text-muted-foreground [&_svg]:size-5">
    {icon}
  </span>
);

const zipsNow = (zips: ZipDownload[]): Now => {
  const packing = zips.filter((zip) => !zip.started);
  const known = packing.every((zip) => zip.totalBytes);
  const sum = (of: "processedBytes" | "totalBytes") =>
    packing.reduce((total, zip) => total + (zip[of] ?? 0), 0);
  const [first] = packing.length ? packing : zips;
  return {
    title:
      packing.length > 1
        ? `Packing ${packing.length} zips`
        : first!.started
          ? "Download started"
          : zipTitle(first!),
    note:
      packing.length > 1 && known
        ? `${formatBytes(sum("processedBytes"))} of ${formatBytes(sum("totalBytes"))}`
        : zipNote(first!),
    picture: iconPicture(<Download aria-hidden />),
    percent: packing.length
      ? known
        ? percentOf(sum("processedBytes"), sum("totalBytes"))
        : null
      : undefined,
  };
};

const downloadsNow = (
  downloads: ReturnType<typeof useDesktopDownloads>["downloads"],
): Now => {
  const { active, completed, percent } = summarizeDownloads(downloads);
  const [one] = active.length
    ? active
    : completed.length
      ? completed
      : downloads;
  const many = (active.length ? active : downloads).length > 1;
  return {
    title: many
      ? active.length
        ? `Downloading ${countFiles(active.length)}`
        : `${countFiles(completed.length)} downloaded`
      : one!.name,
    note: downloadNote(one!),
    picture: iconPicture(
      <ItemIcon
        item={{ kind: "file", mimeType: one!.mimeType, name: one!.name }}
      />,
    ),
    percent: active.length ? percent : undefined,
  };
};

const unfinishedNow = (unfinished: UnfinishedUpload[]): Now => ({
  title:
    unfinished.length === 1
      ? "1 upload didn't finish"
      : `${unfinished.length} uploads didn't finish`,
  note: "Pick it again to resume",
  picture: iconPicture(<Clock aria-hidden />),
});

/** The toasts sit above the card, however tall it is. */
const useCardHeight = (shown: boolean) => {
  const card = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    if (!card.current) return;
    const root = document.documentElement.style;
    const watcher = new ResizeObserver(([entry]) =>
      root.setProperty(
        "--transfer-card",
        `${entry!.borderBoxSize[0]!.blockSize}px`,
      ),
    );
    watcher.observe(card.current);
    return () => {
      watcher.disconnect();
      root.removeProperty("--transfer-card");
    };
  }, [shown]);
  return card;
};

/** Told in quarters: a screen reader can't follow every file. */
const spoken = (summary: TransferSummary, offline: boolean) => {
  if (offline) return "Waiting for connection";
  if (!summary.busy) return headline(summary);
  const quarter = Math.floor(summary.percent / 25) * 25;
  return `Uploading ${countFiles(summary.count)}, ${quarter}%`;
};

const NONE: never[] = [];

/**
 * Everything on its way to or from the drive, in the corner: files being sent,
 * zips being packed, and what the desktop app saves.
 */
// Each branch is one kind of transfer the card can show.
// fallow-ignore-next-line complexity
export function TransferCard({
  files = NONE,
  zips = NONE,
  unfinished = NONE,
  destination,
  openButton,
  closesItself = false,
  onCancel,
  onRetry,
  canRetry = () => true,
  onClear,
  onDismissZip,
  onForget,
}: {
  files?: TransferFile[];
  zips?: ZipDownload[];
  /** Uploads an earlier visit left behind. */
  unfinished?: UnfinishedUpload[];
  /** The folder's name the files go into. */
  destination?: string;
  openButton?: ReactNode;
  /** A finished upload leaves by itself after a while. */
  closesItself?: boolean;
  canRetry?: RowActions["canRetry"];
  /** Takes finished and failed files off the list. */
  onClear?: () => void;
  onDismissZip?: (key: string) => void;
  onForget?: (item: UnfinishedUpload) => void;
} & Partial<Pick<RowActions, "onCancel" | "onRetry">>) {
  const { api, downloads } = useDesktopDownloads();
  const summary = useMemo(() => summarize(files), [files]);
  const connectionDown = useConnectionDown();
  const isOpen = useOpen();
  const [hidden, setHidden] = useState<string[]>([]);
  const { busy, failed, sent } = summary;
  const offline = busy && connectionDown;
  const speed = useUploadSpeed(busy && !connectionDown);
  const left = unfinished.filter((item) => !hidden.includes(item.storageKey));
  const downloading = summarizeDownloads(downloads).active.length > 0;
  const packing = zips.some((zip) => !zip.started);
  const shown = files.length + zips.length + downloads.length + left.length > 0;

  const now: Now | null = !shown
    ? null
    : busy || (files.length && !packing && !downloading)
      ? {
          title: headline(summary),
          note: busy
            ? waitingNote(summary, speed, offline)
            : destination
              ? `In ${destination}`
              : formatBytes(summary.totalBytes),
          // One picture for the whole batch: a changing one pulls the eye.
          picture: (
            <UploadThumb className="size-11 rounded-lg" file={files[0]!.file} />
          ),
          percent: busy ? summary.percent : undefined,
        }
      : zips.length && (packing || !downloads.length)
        ? zipsNow(zips)
        : downloads.length
          ? downloadsNow(downloads)
          : unfinishedNow(left);
  const working = busy || packing || downloading;

  useLeaveWarning(busy);
  useAwakePhone(busy);
  useTabTitle(
    working && now
      ? [
          now.percent == null ? null : `${now.percent}%`,
          busy ? destination : now.title,
        ]
          .filter(Boolean)
          .join(" · ") || null
      : null,
  );
  const card = useCardHeight(shown);

  const allSent = files.length > 0 && !busy && failed.length === 0;
  useEffect(() => {
    if (!closesItself || !allSent || isOpen) return;
    // Not while someone is about to press Open.
    const timer = setInterval(() => {
      if (!card.current?.matches(":hover, :focus-within")) onClear?.();
    }, CLOSES_AFTER_MS);
    return () => clearInterval(timer);
  }, [allSent, card, closesItself, isOpen, onClear]);
  // The next transfer starts folded.
  useEffect(() => {
    if (!shown) setOpen(false);
  }, [shown]);

  const close = () => {
    onClear?.();
    setHidden(unfinished.map((item) => item.storageKey));
    if (api && downloads.length) void downloadAction(api.clearFinished());
  };
  const cancelAll = async () => {
    const ok = await confirmAction({
      title: "Stop uploading?",
      description: sent.length
        ? `${countFiles(sent.length)} already uploaded ${sent.length === 1 ? "stays" : "stay"} in the folder.`
        : undefined,
      confirmLabel: "Stop uploading",
      destructive: true,
    });
    if (ok)
      onCancel?.(
        [...summary.waiting, ...summary.sending].map(({ key }) => key),
      );
  };
  const retryable = failed.filter(canRetry);
  const actions = {
    onCancel: onCancel ?? (() => {}),
    onRetry: onRetry ?? (() => {}),
    canRetry,
  };

  return (
    <>
      <p aria-live="polite" className="sr-only">
        {files.length ? spoken(summary, offline) : ""}
      </p>
      <p aria-live="polite" className="sr-only">
        {zips.length ? zipsNow(zips).title : ""}
      </p>
      {now ? (
        <section
          aria-label="Transfers"
          className="fixed inset-x-3 bottom-[calc(5.25rem+env(safe-area-inset-bottom))] z-37 animate-in overflow-hidden rounded-xl border border-border bg-popover text-popover-foreground shadow-floating duration-260 ease-out fade-in slide-in-from-bottom-2 motion-reduce:animate-none sm:inset-x-auto sm:end-6 sm:bottom-6 sm:w-88 [body:has([data-slot=mini-player])_&]:bottom-[calc(10.625rem+env(safe-area-inset-bottom))] sm:[body:has([data-slot=mini-player])_&]:bottom-27.5"
          data-slot="transfer-card"
          ref={card}
        >
          {isOpen ? (
            <div className="max-h-[calc(100dvh-16rem)] scrollbar-thin overflow-y-auto border-b border-border px-3 py-2">
              {files.length ? (
                <FileRows
                  {...actions}
                  extraRows={zips.length + downloads.length + left.length}
                  files={files}
                  speed={speed}
                  summary={summary}
                  onCancelAll={() => void cancelAll()}
                />
              ) : null}
              {zips.map((zip) => (
                <ZipRow
                  key={zip.key}
                  zip={zip}
                  onCancel={() => onDismissZip?.(zip.key)}
                />
              ))}
              {api
                ? downloads.map((download) => (
                    <DownloadRow
                      api={api}
                      download={download}
                      key={download.id}
                    />
                  ))
                : null}
              {left.map((item) => (
                <UnfinishedRow
                  item={item}
                  key={item.storageKey}
                  onForget={() => onForget?.(item)}
                />
              ))}
            </div>
          ) : null}
          <div className="flex h-17 items-center gap-3 px-3">
            {now.picture}
            <div className="grid min-w-0 flex-1">
              <span className="truncate text-body font-medium tabular-nums">
                {now.title}
              </span>
              <span className="truncate text-label text-muted-foreground tabular-nums">
                {now.note}
              </span>
            </div>
            {files.length ? (
              retryable.length ? (
                isOpen ? null : (
                  <Button
                    size="xs"
                    variant="outline"
                    onClick={() => onRetry?.(retryable.map(({ key }) => key))}
                  >
                    Retry {retryable.length}
                  </Button>
                )
              ) : busy ? null : (
                openButton
              )
            ) : api && downloads.length === 1 && !isOpen ? (
              <DownloadButton api={api} download={downloads[0]!} />
            ) : null}
            <div className="flex gap-1">
              <Button
                aria-expanded={isOpen}
                aria-label={isOpen ? "Hide files" : "Show files"}
                size="icon-sm"
                variant="ghost-muted"
                onClick={() => setOpen(!isOpen)}
              >
                {isOpen ? (
                  <ChevronDown aria-hidden />
                ) : (
                  <ChevronUp aria-hidden />
                )}
              </Button>
              {working ? null : (
                <Button
                  aria-label="Close transfers"
                  size="icon-sm"
                  variant="ghost-muted"
                  onClick={close}
                >
                  <X aria-hidden />
                </Button>
              )}
            </div>
          </div>
          {now.percent == null ? null : (
            <Bar label={now.title} paused={offline} value={now.percent} />
          )}
        </section>
      ) : null}
    </>
  );
}
