import { useVirtualizer } from "@tanstack/react-virtual";
import { Check, ChevronDown, CircleAlert, X } from "lucide-react";
import { useRef, useState, type ReactNode } from "react";

import { MiddleName } from "@/components/file-list/middle-name";
import { formatBytes } from "@/lib/format-bytes";
import { countFiles, type TransferFile } from "@/lib/transfers/transfer-list";
import { Button } from "@staaash/ui/components/button";
import { cn } from "@staaash/ui/utils";

import { ProgressRing, UploadThumb } from "./upload-thumb";

export type RowActions = {
  onCancel: (keys: string[]) => void;
  onRetry: (keys: string[]) => void;
  canRetry: (file: TransferFile) => boolean;
};

export const percentOf = (done: number, total: number) =>
  total > 0 ? Math.min(100, Math.floor((done / total) * 100)) : 100;

export const sentPercent = ({ file, sentBytes, status }: TransferFile) =>
  status === "waiting" ? 0 : percentOf(sentBytes, file.size);

export const bytesNote = ({ note, status, sentBytes, file }: TransferFile) => {
  if (note) return note;
  return status === "sending" && sentBytes < file.size
    ? `${formatBytes(sentBytes)} of ${formatBytes(file.size)}`
    : formatBytes(file.size);
};

/** One place in the list: a picture, two lines, and what you can do. */
export function Row({
  icon,
  title,
  note,
  children,
  className,
}: {
  icon: ReactNode;
  title: ReactNode;
  note: ReactNode;
  children?: ReactNode;
  className?: string;
}) {
  return (
    <div className={cn("flex h-12 items-center gap-2.5", className)}>
      {icon}
      <div className="grid min-w-0 flex-1">
        {title}
        <span className="truncate text-label text-muted-foreground tabular-nums">
          {note}
        </span>
      </div>
      {children}
    </div>
  );
}

export function RowIcon({ children }: { children: ReactNode }) {
  return (
    <span className="grid size-9 shrink-0 place-items-center rounded-md bg-hover text-muted-foreground [&_svg]:size-4.5">
      {children}
    </span>
  );
}

function FileRow({
  file,
  onCancel,
  onRetry,
  canRetry,
}: { file: TransferFile } & RowActions) {
  const failed = file.status === "failed";
  return (
    <Row
      className={cn(failed && "h-auto min-h-12 py-1.5")}
      icon={<UploadThumb file={file.file} key={`thumb-${file.key}`} />}
      note={
        failed ? (
          // It says what to do next, so it wraps instead of being cut off.
          <span className="whitespace-normal text-destructive-foreground">
            {file.error}
          </span>
        ) : (
          bytesNote(file)
        )
      }
      title={
        <MiddleName
          className="text-body"
          name={file.name.slice(file.name.lastIndexOf("/") + 1)}
        />
      }
    >
      {file.status === "sending" ? (
        <ProgressRing key={`ring-${file.key}`} value={sentPercent(file)} />
      ) : null}
      {file.status === "sent" ? (
        <Check
          aria-label="Uploaded"
          className="size-5 text-success-foreground"
          role="img"
        />
      ) : null}
      {failed && canRetry(file) ? (
        <Button size="xs" variant="outline" onClick={() => onRetry([file.key])}>
          Retry
        </Button>
      ) : null}
      {/* Keeps its room on a finished file, so the ring never moves. Its key
          takes the focus away when another file comes, so Enter can't hit it. */}
      <Button
        key={`x-${file.key}`}
        aria-label={`${failed ? "Remove" : "Cancel"} ${file.name}`}
        className={cn(file.status === "sent" && "invisible")}
        size="icon-xs"
        variant="ghost-muted"
        onClick={() => onCancel([file.key])}
      >
        <X aria-hidden />
      </Button>
    </Row>
  );
}

/**
 * One place in the list. Under the pointer or with the focus it holds on to
 * its file, so the X never hits the file that came next.
 */
export function Place({
  file,
  byKey,
  ...actions
}: { file: TransferFile; byKey: Map<string, TransferFile> } & RowActions) {
  const [pointed, setPointed] = useState<string | null>(null);
  const [focused, setFocused] = useState<string | null>(null);
  const withFocus = byKey.get(focused ?? "");
  const shown =
    byKey.get(pointed ?? "") ??
    (withFocus?.status === "sent" ? undefined : withFocus) ??
    file;
  return (
    <div
      onBlur={() => setFocused(null)}
      onFocus={() => setFocused(shown.key)}
      onPointerEnter={(event) =>
        event.pointerType === "mouse" && setPointed(file.key)
      }
      onPointerLeave={() => setPointed(null)}
    >
      <FileRow {...actions} file={shown} />
    </div>
  );
}

/** Opened files. A batch can be thousands, so only the ones on screen mount. */
export function OpenedFiles({
  files,
  className,
  ...actions
}: { files: TransferFile[]; className: string } & RowActions) {
  const scroller = useRef<HTMLDivElement>(null);
  const virtualizer = useVirtualizer({
    count: files.length,
    getScrollElement: () => scroller.current,
    getItemKey: (index) => files[index]!.key,
    estimateSize: () => 48,
    overscan: 6,
  });
  return (
    <div
      className={cn("scrollbar-thin overflow-y-auto", className)}
      ref={scroller}
    >
      <div className="relative" style={{ height: virtualizer.getTotalSize() }}>
        {virtualizer.getVirtualItems().map((item) => (
          <div
            className="absolute inset-x-0"
            data-index={item.index}
            key={item.key}
            ref={virtualizer.measureElement}
            style={{ top: item.start }}
          >
            <FileRow {...actions} file={files[item.index]!} />
          </div>
        ))}
      </div>
    </div>
  );
}

function Unfold({
  open,
  label,
  onClick,
}: {
  open: boolean;
  label: string;
  onClick: () => void;
}) {
  return (
    <Button
      aria-expanded={open}
      aria-label={`${open ? "Hide" : "Show"} ${label}`}
      size="icon-xs"
      variant="ghost-muted"
      onClick={onClick}
    >
      <ChevronDown
        aria-hidden
        className={cn(
          "transition-transform duration-150 motion-reduce:transition-none",
          open && "rotate-180",
        )}
      />
    </Button>
  );
}

/** Failures as one row, as tall as the file row whose place it takes. */
export function FailedRow({
  failed,
  open,
  onOpen,
  onRetry,
  canRetry,
}: {
  failed: TransferFile[];
  open: boolean;
  onOpen: () => void;
} & Pick<RowActions, "onRetry" | "canRetry">) {
  const reasons = new Set(failed.map((file) => file.error));
  const retryable = failed.filter(canRetry);
  return (
    <Row
      className="-mx-1.5 rounded-lg bg-destructive/8 px-1.5"
      icon={
        <span className="grid w-9 shrink-0 place-items-center">
          <CircleAlert
            aria-hidden
            className="size-4.5 text-destructive-foreground"
          />
        </span>
      }
      note={reasons.size === 1 ? failed[0]!.error : "For different reasons"}
      title={
        <span className="truncate text-body font-medium">
          {countFiles(failed.length)} didn&apos;t upload
        </span>
      }
    >
      {retryable.length ? (
        <Button
          size="xs"
          variant="outline"
          onClick={() => onRetry(retryable.map(({ key }) => key))}
        >
          {failed.length === 1 ? "Retry" : "Retry all"}
        </Button>
      ) : null}
      <Unfold label="failed files" open={open} onClick={onOpen} />
    </Row>
  );
}
