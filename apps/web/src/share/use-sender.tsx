import {
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import type { ShareSenderName } from "@staaash/db/client";

import { randomClientId } from "@/lib/client-id";
import {
  collectDirectoryDropSelection,
  createFolderUploadSelection,
  getDirectoryDropEntries,
  getUploadDirectoryPath,
  type FolderUploadSelection,
} from "@/lib/transfers/folder-upload";
import {
  Field,
  FieldDescription,
  FieldLabel,
} from "@staaash/ui/components/field";
import { Input } from "@staaash/ui/components/input";
import { toast } from "@staaash/ui/components/toast";
import { cn } from "@staaash/ui/utils";

import { prepareLinkUpload, sendLinkFile } from "./link-upload";

/** One file a visitor sends. */
export type SentFile = {
  key: string;
  name: string;
  file: File;
  /** The shared folder that was open when it was added. */
  into: string | undefined;
  status: "waiting" | "sending" | "sent" | "failed";
  sentBytes: number;
  error?: string;
};

type Job = { key: string; file: File; folderId: string };

// Like the drive's own uploads: a few files at a time, the rest wait.
const FILES_AT_ONCE = 3;

const errorText = (error: unknown) =>
  error instanceof Error ? error.message : "Something went wrong. Try again.";

/** What one link's visitor sends. */
class LinkUploads {
  rows: SentFile[] = [];
  senderName = "";
  private waiting: Job[] = [];
  private running = new Map<string, AbortController>();
  private retryable = new Map<string, Job>();
  // Rows stopped while their folders were still being prepared.
  private stopped = new Set<string>();
  private listeners = new Set<() => void>();

  constructor(private token: string) {}

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  };

  private setRows(rows: SentFile[]) {
    this.rows = rows;
    for (const listener of this.listeners) listener();
  }

  private update(key: string, patch: Partial<SentFile>) {
    this.setRows(
      this.rows.map((row) => (row.key === key ? { ...row, ...patch } : row)),
    );
  }

  private pump() {
    while (this.running.size < FILES_AT_ONCE && this.waiting.length) {
      const { key, file, folderId } = this.waiting.shift()!;
      const controller = new AbortController();
      this.running.set(key, controller);
      this.update(key, { status: "sending", sentBytes: 0, error: undefined });
      sendLinkFile({
        token: this.token,
        folderId,
        file,
        signal: controller.signal,
        onProgress: (sentBytes) => this.update(key, { sentBytes }),
      })
        .then(() => {
          this.retryable.delete(key);
          this.update(key, { status: "sent", sentBytes: file.size });
        })
        .catch((error: unknown) => {
          if (!controller.signal.aborted) this.fail([key], error);
        })
        .finally(() => {
          this.running.delete(key);
          this.pump();
        });
    }
  }

  add(rows: SentFile[]) {
    this.setRows([...this.rows, ...rows]);
  }

  fail(keys: string[], error: unknown) {
    for (const key of keys)
      this.update(key, { status: "failed", error: errorText(error) });
  }

  start(jobs: Job[]) {
    const live = jobs.filter((job) => !this.stopped.has(job.key));
    for (const job of live) this.retryable.set(job.key, job);
    this.waiting.push(...live);
    this.pump();
  }

  canRetry(key: string) {
    return this.retryable.has(key);
  }

  retry(key: string) {
    const job = this.retryable.get(key);
    if (!job) return;
    this.update(key, { status: "waiting", sentBytes: 0, error: undefined });
    this.waiting.push(job);
    this.pump();
  }

  /** Stops a file on its way, or takes a failed one off the list. */
  stop(key: string) {
    this.stopped.add(key);
    this.running.get(key)?.abort();
    this.waiting = this.waiting.filter((job) => job.key !== key);
    this.retryable.delete(key);
    this.setRows(this.rows.filter((row) => row.key !== key));
  }

  clearSent = () =>
    this.setRows(this.rows.filter((row) => row.status !== "sent"));
}

// Outside React, so sending goes on while the visitor opens a subfolder.
const byLink = new Map<string, LinkUploads>();
const uploadsOf = (token: string) => {
  const uploads = byLink.get(token) ?? new LinkUploads(token);
  byLink.set(token, uploads);
  return uploads;
};

/** Takes in files over the whole window, so a drop anywhere sends them. */
function useWindowDrop(
  onDrop: (selection: Promise<FolderUploadSelection>) => void,
  enabled: boolean,
) {
  const [over, setOver] = useState(false);
  const depth = useRef(0);
  const latest = useRef(onDrop);
  latest.current = onDrop;

  useEffect(() => {
    if (!enabled) return;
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
  }, [enabled]);

  return over;
}

/**
 * Sending files through a link: the files on their way, whether a drop is over
 * the window, and the name field when the link asks for one.
 */
export function useSender({
  token,
  asks,
  folderId,
  enabled = true,
}: {
  token: string;
  asks: ShareSenderName;
  /** The open folder, on a link that shows it. */
  folderId?: string;
  enabled?: boolean;
}) {
  const uploads = uploadsOf(token);
  const getRows = () => uploads.rows;
  const rows = useSyncExternalStore(uploads.subscribe, getRows, getRows);
  const [senderName, setSenderName] = useState(uploads.senderName);
  const [nameMissing, setNameMissing] = useState(false);
  const nameInput = useRef<HTMLInputElement>(null);

  const busy = rows.some(
    (row) => row.status === "waiting" || row.status === "sending",
  );
  useEffect(() => {
    if (!busy) return;
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [busy]);

  const send = async (selection: FolderUploadSelection) => {
    if (selection.files.length === 0) return;
    const name = senderName.trim();
    if (asks === "required" && !name) {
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
        file,
        into: folderId,
        status: "waiting",
        sentBytes: 0,
      })),
    );
    try {
      const target = await prepareLinkUpload(
        token,
        asks === "off" ? "" : name,
        selection.directoryPaths,
        folderId,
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
  }, enabled);

  const nameField: ReactNode =
    !enabled || asks === "off" ? null : (
      <Field>
        <FieldLabel htmlFor="sender-name">
          Your name
          {asks === "optional" ? (
            <span className="font-normal text-muted-foreground">Optional</span>
          ) : null}
        </FieldLabel>
        <Input
          ref={nameInput}
          aria-invalid={nameMissing || undefined}
          aria-required={asks === "required"}
          autoComplete="name"
          id="sender-name"
          maxLength={80}
          value={senderName}
          onChange={(event) => {
            uploads.senderName = event.target.value;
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
    );

  return { uploads, rows, dragging, send, nameField };
}

export type Sender = ReturnType<typeof useSender>;
