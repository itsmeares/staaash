import { Check, CircleAlert, FolderUp, Upload, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { ItemIcon } from "@/components/file-list/file-list";
import { MiddleName } from "@/components/file-list/middle-name";
import { DayMonth } from "@/components/time-provider";
import { randomClientId } from "@/lib/client-id";
import { formatBytes } from "@/lib/format-bytes";
import type { Plain } from "@/lib/plain";
import {
  collectDirectoryDropSelection,
  createFolderUploadSelection,
  getDirectoryDropEntries,
  getUploadDirectoryPath,
  type FolderUploadSelection,
} from "@/lib/transfers/folder-upload";
import type { PublicShareView } from "@/server/sharing/public-view";
import { ProgressRing } from "@/src/workspace/transfers";
import { Button } from "@staaash/ui/components/button";
import { Card } from "@staaash/ui/components/card";
import {
  Field,
  FieldDescription,
  FieldLabel,
} from "@staaash/ui/components/field";
import { Input } from "@staaash/ui/components/input";
import { toast } from "@staaash/ui/components/toast";
import { cn } from "@staaash/ui/utils";

import { prepareLinkUpload, sendLinkFile } from "./link-upload";
import { ShareShell } from "./share-shell";

type UploadLink = Extract<Plain<PublicShareView>, { kind: "upload" }>;

type Row = {
  key: string;
  name: string;
  size: number;
  mimeType: string;
  status: "waiting" | "sending" | "sent" | "failed";
  sentBytes: number;
  error?: string;
};

type Job = { key: string; file: File; folderId: string };

// Like the drive's own uploads: a few files at a time, the rest wait.
const FILES_AT_ONCE = 3;

const errorText = (error: unknown) =>
  error instanceof Error ? error.message : "Something went wrong. Try again.";

function useLinkUploads(token: string) {
  const [rows, setRows] = useState<Row[]>([]);
  const waiting = useRef<Job[]>([]);
  const running = useRef(new Map<string, AbortController>());
  const retryable = useRef(new Map<string, Job>());
  // Rows stopped while their folders were still being prepared.
  const stopped = useRef(new Set<string>());

  const update = (key: string, patch: Partial<Row>) =>
    setRows((current) =>
      current.map((row) => (row.key === key ? { ...row, ...patch } : row)),
    );

  const pump = () => {
    while (running.current.size < FILES_AT_ONCE && waiting.current.length) {
      const job = waiting.current.shift()!;
      const controller = new AbortController();
      running.current.set(job.key, controller);
      update(job.key, { status: "sending", sentBytes: 0, error: undefined });
      sendLinkFile({
        token,
        folderId: job.folderId,
        file: job.file,
        signal: controller.signal,
        onProgress: (sentBytes) => update(job.key, { sentBytes }),
      })
        .then(() => {
          retryable.current.delete(job.key);
          update(job.key, { status: "sent", sentBytes: job.file.size });
        })
        .catch((error: unknown) => {
          if (!controller.signal.aborted)
            update(job.key, { status: "failed", error: errorText(error) });
        })
        .finally(() => {
          running.current.delete(job.key);
          pump();
        });
    }
  };

  const busy = rows.some(
    (row) => row.status === "waiting" || row.status === "sending",
  );
  useEffect(() => {
    if (!busy) return;
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [busy]);

  return {
    rows,
    add: (added: Row[]) => setRows((current) => [...current, ...added]),
    fail: (keys: string[], error: unknown) => {
      for (const key of keys)
        update(key, { status: "failed", error: errorText(error) });
    },
    start: (jobs: Job[]) => {
      const live = jobs.filter((job) => !stopped.current.has(job.key));
      for (const job of live) retryable.current.set(job.key, job);
      waiting.current.push(...live);
      pump();
    },
    retry: (key: string) => {
      const job = retryable.current.get(key);
      if (!job) return;
      update(key, { status: "waiting", sentBytes: 0, error: undefined });
      waiting.current.push(job);
      pump();
    },
    canRetry: (key: string) => retryable.current.has(key),
    stop: (key: string) => {
      stopped.current.add(key);
      running.current.get(key)?.abort();
      waiting.current = waiting.current.filter((job) => job.key !== key);
      retryable.current.delete(key);
      setRows((current) => current.filter((row) => row.key !== key));
    },
  };
}

/** Takes in files over the whole window, so a drop anywhere sends them. */
function useWindowDrop(
  onDrop: (selection: Promise<FolderUploadSelection>) => void,
) {
  const [over, setOver] = useState(false);
  const depth = useRef(0);
  const latest = useRef(onDrop);
  latest.current = onDrop;

  useEffect(() => {
    const carriesFiles = (event: DragEvent) =>
      event.dataTransfer?.types.includes("Files") ?? false;
    const enter = (event: DragEvent) => {
      if (!carriesFiles(event)) return;
      event.preventDefault();
      depth.current += 1;
      setOver(true);
    };
    const leave = (event: DragEvent) => {
      if (!carriesFiles(event)) return;
      depth.current = Math.max(0, depth.current - 1);
      if (depth.current === 0) setOver(false);
    };
    const overHandler = (event: DragEvent) => {
      if (carriesFiles(event)) event.preventDefault();
    };
    const drop = (event: DragEvent) => {
      if (!carriesFiles(event) || !event.dataTransfer) return;
      event.preventDefault();
      depth.current = 0;
      setOver(false);
      // Entries must be read before the drop event ends.
      const entries = getDirectoryDropEntries([...event.dataTransfer.items]);
      const files = [...event.dataTransfer.files];
      latest.current(
        entries.some((entry) => entry.isDirectory)
          ? collectDirectoryDropSelection(entries)
          : Promise.resolve(createFolderUploadSelection(files)),
      );
    };
    window.addEventListener("dragenter", enter);
    window.addEventListener("dragleave", leave);
    window.addEventListener("dragover", overHandler);
    window.addEventListener("drop", drop);
    return () => {
      window.removeEventListener("dragenter", enter);
      window.removeEventListener("dragleave", leave);
      window.removeEventListener("dragover", overHandler);
      window.removeEventListener("drop", drop);
    };
  }, []);

  return over;
}

function UploadRow({
  row,
  canRetry,
  onRetry,
  onStop,
}: {
  row: Row;
  canRetry: boolean;
  onRetry: () => void;
  onStop: () => void;
}) {
  const progress = row.size ? (row.sentBytes / row.size) * 100 : 100;
  return (
    <li className="flex min-h-14 items-center gap-3 border-t border-border py-2 first:border-t-0">
      <ItemIcon
        item={{ kind: "file", mimeType: row.mimeType, name: row.name }}
      />
      <span className="grid min-w-0 flex-1 gap-0.5">
        <MiddleName className="text-body" name={row.name} />
        <span
          className={cn(
            "text-label tabular-nums",
            row.status === "failed"
              ? "text-destructive-foreground"
              : "text-muted-foreground",
          )}
        >
          {row.status === "failed"
            ? row.error
            : row.status === "sending"
              ? `${formatBytes(row.sentBytes)} of ${formatBytes(row.size)}`
              : formatBytes(row.size)}
        </span>
      </span>
      {row.status === "sent" ? (
        <span className="flex items-center gap-1.5 text-label text-muted-foreground">
          <Check aria-hidden className="size-4 text-primary" />
          Sent
        </span>
      ) : row.status === "failed" ? (
        <>
          <CircleAlert
            aria-hidden
            className="size-4 text-destructive-foreground"
          />
          {canRetry ? (
            <Button size="xs" variant="outline" onClick={onRetry}>
              Try again
            </Button>
          ) : null}
        </>
      ) : (
        <>
          {row.status === "sending" ? (
            <ProgressRing value={progress} />
          ) : (
            <span className="text-label text-muted-foreground">Waiting</span>
          )}
          <Button
            aria-label={`Stop ${row.name}`}
            size="icon-sm"
            variant="ghost-muted"
            onClick={onStop}
          >
            <X aria-hidden />
          </Button>
        </>
      )}
    </li>
  );
}

function DropZone({
  dragging,
  onPick,
}: {
  dragging: boolean;
  onPick: (files: File[]) => void;
}) {
  const filesInput = useRef<HTMLInputElement>(null);
  const folderInput = useRef<HTMLInputElement>(null);
  const pick = (input: HTMLInputElement) => {
    if (input.files?.length) onPick([...input.files]);
    input.value = "";
  };

  return (
    <div
      className={cn(
        "grid min-h-48 place-items-center rounded-2xl border-2 border-dashed px-6 py-8 text-center transition-colors duration-150 motion-reduce:transition-none",
        dragging ? "border-primary bg-primary/6" : "border-foreground/14",
      )}
    >
      <div className="grid justify-items-center gap-3">
        <span
          className={cn(
            "grid size-12 place-items-center rounded-full transition-colors duration-150 motion-reduce:transition-none",
            dragging
              ? "bg-primary/12 text-primary"
              : "bg-foreground/6 text-muted-foreground",
          )}
        >
          <Upload aria-hidden className="size-5" />
        </span>
        <p className="m-0 text-body font-medium pointer-coarse:hidden">
          {dragging ? "Drop to send" : "Drag files or folders here"}
        </p>
        <div className="mt-1 flex flex-wrap justify-center gap-2">
          <Button onClick={() => filesInput.current?.click()}>
            <Upload aria-hidden />
            Choose files
          </Button>
          <Button
            variant="outline"
            onClick={() => folderInput.current?.click()}
          >
            <FolderUp aria-hidden />
            Choose a folder
          </Button>
        </div>
      </div>
      <input
        ref={filesInput}
        hidden
        multiple
        type="file"
        onChange={(event) => pick(event.currentTarget)}
      />
      <input
        ref={folderInput}
        hidden
        type="file"
        {...{ webkitdirectory: "" }}
        onChange={(event) => pick(event.currentTarget)}
      />
    </div>
  );
}

function SentFiles({
  uploads,
}: {
  uploads: ReturnType<typeof useLinkUploads>;
}) {
  const { rows } = uploads;
  if (rows.length === 0) return null;
  const sentCount = rows.filter((row) => row.status === "sent").length;
  const failedCount = rows.filter((row) => row.status === "failed").length;
  return (
    <section aria-labelledby="sent-files" className="grid gap-2">
      <h2
        className="m-0 flex items-baseline justify-between gap-3 text-body font-semibold"
        id="sent-files"
      >
        Your files
        <span
          aria-live="polite"
          className="text-label font-normal text-muted-foreground tabular-nums"
        >
          {sentCount === rows.length
            ? "All sent"
            : `${sentCount} of ${rows.length} sent${failedCount ? `, ${failedCount} failed` : ""}`}
        </span>
      </h2>
      <Card render={<ul />} className="m-0 list-none px-4 py-1">
        {rows.map((row) => (
          <UploadRow
            canRetry={uploads.canRetry(row.key)}
            key={row.key}
            row={row}
            onRetry={() => uploads.retry(row.key)}
            onStop={() => uploads.stop(row.key)}
          />
        ))}
      </Card>
    </section>
  );
}

export function UploadLinkPage({
  link,
  token,
}: {
  link: UploadLink;
  token: string;
}) {
  const uploads = useLinkUploads(token);
  const [senderName, setSenderName] = useState("");
  const [nameMissing, setNameMissing] = useState(false);
  const nameInput = useRef<HTMLInputElement>(null);

  const send = async (selection: FolderUploadSelection) => {
    if (selection.files.length === 0) return;
    const name = senderName.trim();
    if (link.senderName === "required" && !name) {
      setNameMissing(true);
      nameInput.current?.focus();
      return;
    }
    const keyed = selection.files.map((entry) => ({
      ...entry,
      key: randomClientId(),
    }));
    uploads.add(
      keyed.map(({ key, file, relativePath }) => ({
        key,
        name: relativePath,
        size: file.size,
        mimeType: file.type,
        status: "waiting",
        sentBytes: 0,
      })),
    );
    try {
      const target = await prepareLinkUpload(
        token,
        link.senderName === "off" ? "" : name,
        selection.directoryPaths,
      );
      const folders = new Map(
        target.folders.map((folder) => [folder.path, folder.folderId]),
      );
      uploads.start(
        keyed.map(({ key, file, relativePath }) => ({
          key,
          file,
          folderId:
            folders.get(getUploadDirectoryPath(relativePath)) ??
            target.folderId,
        })),
      );
    } catch (error) {
      uploads.fail(
        keyed.map(({ key }) => key),
        error,
      );
    }
  };

  const dragging = useWindowDrop((selection) => {
    void selection.then(send).catch((error: unknown) => {
      toast.error(errorText(error));
    });
  });

  return (
    <ShareShell label={null}>
      <div className="mx-auto grid w-full max-w-xl gap-8 pt-6">
        <div className="grid gap-2">
          <h1 className="m-0 font-heading text-headline font-semibold break-words">
            {link.title}
          </h1>
          {link.note ? (
            <p className="m-0 text-body whitespace-pre-line text-foreground/80">
              {link.note}
            </p>
          ) : null}
          <p className="m-0 text-label text-muted-foreground">
            Link expires <DayMonth value={link.expiresAt} />
          </p>
        </div>

        {link.senderName === "off" ? null : (
          <Field>
            <FieldLabel htmlFor="sender-name">
              Your name
              {link.senderName === "optional" ? (
                <span className="font-normal text-muted-foreground">
                  Optional
                </span>
              ) : null}
            </FieldLabel>
            <Input
              ref={nameInput}
              aria-invalid={nameMissing || undefined}
              aria-required={link.senderName === "required"}
              autoComplete="name"
              id="sender-name"
              maxLength={80}
              value={senderName}
              onChange={(event) => {
                setSenderName(event.target.value);
                setNameMissing(false);
              }}
            />
            <FieldDescription
              className={cn(nameMissing && "text-destructive-foreground")}
            >
              {nameMissing
                ? "Add your name to send files."
                : "Your files go into a folder with this name."}
            </FieldDescription>
          </Field>
        )}

        <DropZone
          dragging={dragging}
          onPick={(files) => void send(createFolderUploadSelection(files))}
        />

        <SentFiles uploads={uploads} />
      </div>
    </ShareShell>
  );
}
