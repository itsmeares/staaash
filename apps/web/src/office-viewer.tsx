// Word, Excel, PowerPoint and PDF files in the browser office editor. The
// editor runs in one locked frame: a sandbox without allow-same-origin, so a
// document that runs script can't use the drive's login or read it. Every
// message from the frame is treated as hostile.
import {
  ArrowLeft,
  Check,
  CircleAlert,
  Download,
  Eye,
  FilePen,
  FileX,
  LoaderCircle,
  MonitorUp,
  Pencil,
} from "lucide-react";
import {
  type Dispatch,
  type ReactNode,
  type RefObject,
  type SetStateAction,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";

import { useBlocker } from "@tanstack/react-router";

import { confirmAction } from "@/components/confirm-dialog";
import type { ViewerFile } from "@/components/file-list/media-viewer";
import { MiddleName } from "@staaash/ui/components/middle-name";
import { appPath } from "@/lib/app-path";
import { randomClientId } from "@/lib/client-id";
import { privateFileUrl } from "@/lib/private-viewer";
import { DIRECT_UPLOAD_MAX_REQUEST_BYTES } from "@/lib/upload-limits";
import { Button } from "@staaash/ui/components/button";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@staaash/ui/components/empty";
import { toast, toastManager } from "@staaash/ui/components/toast";
import { cn } from "@staaash/ui/utils";

import { revisionOf } from "./text-editing";
import {
  saveText,
  uploadText,
  UploadTextError,
  type SaveAttempt,
  type SavedFile,
  type SaveResult,
} from "./text-requests";

const EDITOR = "/office-editor/";
const FRAME_ID = "staaash";
// Each sitting keeps one version, so saving after a pause loses nothing.
const IDLE_SAVE_MS = 3000;
// How long Back waits for a save before asking.
const LEAVE_WAIT_MS = 60_000;

type Kind = "word" | "cell" | "slide" | "pdf";
const APPS: Record<Kind, string> = {
  word: "documenteditor",
  cell: "spreadsheeteditor",
  slide: "presentationeditor",
  pdf: "pdfeditor",
};
// Formats with `editAs` open read-only: saving them back loses parts of the
// file, so editing makes a copy in the modern format.
const FORMATS: Record<string, { kind: Kind; editAs?: string }> = {
  docx: { kind: "word" },
  xlsx: { kind: "cell" },
  pptx: { kind: "slide" },
  pdf: { kind: "pdf" },
  doc: { kind: "word", editAs: "docx" },
  odt: { kind: "word", editAs: "docx" },
  xls: { kind: "cell", editAs: "xlsx" },
  ods: { kind: "cell", editAs: "xlsx" },
  ppt: { kind: "slide", editAs: "pptx" },
  odp: { kind: "slide", editAs: "pptx" },
};
const extensionOf = (name: string) =>
  name.split(".").pop()?.toLowerCase() ?? "";
const formatOf = (name: string) =>
  FORMATS[extensionOf(name)] ?? { kind: "word" as const };

type Status =
  | { kind: "loading" }
  | { kind: "clean" }
  | { kind: "edited" }
  | { kind: "saving" }
  | { kind: "saved" }
  | { kind: "failed"; message: string }
  /** The editor would not open the file at all. */
  | { kind: "refused" };

/** The person's own file, which saves go back to. */
type OfficeEdit = { onSaved: (file: SavedFile) => void };

// The editor's PDF is printed from Staaash's page; the locked frame can't print.
function printPdf(bytes: ArrayBuffer) {
  const url = URL.createObjectURL(
    new Blob([bytes], { type: "application/pdf" }),
  );
  const frame = document.createElement("iframe");
  frame.hidden = true;
  frame.src = url;
  frame.onload = () => {
    try {
      frame.contentWindow?.print();
    } catch {
      // Firefox shows PDFs in a viewer the page can't print from. Opening a
      // tab needs a click, since the editor took a few seconds to make the PDF.
      toastManager.add({
        title: "Ready to print",
        actionProps: {
          children: "Open PDF",
          onClick: () => window.open(url, "_blank", "noopener"),
        },
      });
    }
    window.setTimeout(() => {
      frame.remove();
      URL.revokeObjectURL(url);
    }, 600_000);
  };
  document.body.append(frame);
}

// File > Download as in the editor.
function downloadBytes(bytes: ArrayBuffer, name: string) {
  const url = URL.createObjectURL(new Blob([bytes]));
  const link = document.createElement("a");
  link.href = url;
  // The browser cleans the rest of a download name.
  link.download =
    name.replace(/[\\/:*?"<>|]/g, "_").slice(0, 200) || "document";
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

// The frame script uses the same rule: narrow, or a touch screen whose short
// side is phone-sized.
function compactScreen() {
  const { innerWidth: width, innerHeight: height } = window;
  return (
    width <= 600 ||
    (matchMedia("(pointer: coarse)").matches && Math.min(width, height) <= 600)
  );
}

function editorSetup(name: string, readOnly: boolean) {
  const ext = extensionOf(name);
  const { kind } = formatOf(name);
  const uiTheme = document.documentElement.classList.contains("dark")
    ? "theme-dark"
    : "theme-light";
  const key = randomClientId();
  const params = new URLSearchParams({
    _dc: "0",
    lang: "en",
    customer: "ONLYOFFICE",
    frameEditorId: FRAME_ID,
    parentOrigin: location.origin,
    compact: "true",
    uitheme: uiTheme,
    fileType: ext,
  });
  if (readOnly) params.set("mode", kind === "pdf" ? "fillforms" : "view");
  if (kind === "pdf") params.set("isForm", "false");
  return {
    ext,
    kind,
    src: `${EDITOR}current/web-apps/apps/${APPS[kind]}/main/index.html?${params}`,
    document: {
      title: name,
      // The frame answers this path with the bytes the page hands it.
      url:
        kind === "pdf"
          ? undefined
          : `${location.origin}${EDITOR}current/__doc/${key}.${ext}`,
      fileType: ext,
      key,
      permissions: {
        edit: !readOnly,
        download: true,
        print: true,
        chat: false,
        protect: false,
      },
      ...(kind === "pdf" ? { isForm: false, localOpenFromBinary: true } : {}),
    },
    editorConfig: {
      mode: readOnly ? "view" : "edit",
      coEditing: { mode: "fast", change: false },
      lang: "en",
      user: { id: "staaash", name: "You" },
      customization: {
        compactHeader: true,
        help: false,
        hideRightMenu: true,
        macros: false,
        plugins: false,
        uiTheme,
        features: {
          featuresTips: false,
          spellcheck: { mode: false, change: false },
        },
        anonymous: { request: false, label: "You" },
        // Phones get the desktop editor fitted to the width; the frame folds
        // its side panels.
        ...(compactScreen() && { zoom: -2 }),
      },
    },
  };
}

/** Only the editor's own public files, never the drive, and without cookies. */
async function relayEditorFile(raw: string) {
  let url: URL | null = null;
  try {
    url = new URL(raw);
  } catch {
    // Not a URL: refused below.
  }
  if (
    !url ||
    url.origin !== location.origin ||
    !url.pathname.startsWith(EDITOR) ||
    url.pathname.includes("/__doc/")
  )
    return { buf: new ArrayBuffer(0), status: 404, type: "" };
  try {
    const response = await fetch(url, { credentials: "omit" });
    return {
      buf: await response.arrayBuffer(),
      status: response.status,
      type: response.headers.get("content-type") ?? "",
    };
  } catch {
    // The frame waits for an answer to every request.
    return { buf: new ArrayBuffer(0), status: 502, type: "" };
  }
}

type Target = { fileId: string; folderId: string | null; revision: number };

/** Copies go beside the file, or to the top of Files when its folder is gone. */
async function uploadCopy(
  folderId: string | null,
  name: string,
  bytes: Blob,
  locked: boolean,
) {
  const upload = (folder: string | null) =>
    uploadText({ folderId: folder, name, text: bytes, conflict: "safeRename" });
  try {
    return { copy: await upload(folderId), inFiles: false };
  } catch (error) {
    const folderGone =
      error instanceof UploadTextError && error.code === "FOLDER_NOT_FOUND";
    if (!folderGone || locked || folderId === null) throw error;
    return { copy: await upload(null), inFiles: true };
  }
}

// Lost saves kept to replay. Each holds the whole file.
const LOST_KEPT = 8;

/** Why a save failed, and whether trying again later may work. */
type SaveFailure = { message: string; retry: boolean };

/**
 * Saves the editor's bytes over the file. When the file changed, the saves
 * whose answers never came are sent again with their keys first, so one of
 * them can't come back as a change made elsewhere; a real change elsewhere,
 * or a file gone, gets the bytes as a copy.
 */
function useSaver(file: ViewerFile, edit: OfficeEdit | undefined) {
  // The file saves go to: a conflict makes it the copy.
  const [current, setCurrent] = useState({ id: file.id, name: file.name });
  const sitting = useRef(randomClientId());
  const target = useRef<Target | null>(null);
  const lost = useRef<SaveAttempt[]>([]);

  const send = async (
    fileId: string,
    attempt: SaveAttempt,
  ): Promise<SaveResult> => {
    const result = await saveText(fileId, attempt, sitting.current);
    if (result.kind === "failed" && result.lost)
      // shortcut: keeps the newest 8, so an older lost save that landed still
      // makes a copy; keep more if retries ever outlast that.
      lost.current = [...lost.current, attempt].slice(-LOST_KEPT);
    if (result.kind !== "changed") {
      if (result.kind === "saved") lost.current = [];
      return result;
    }
    // A lost save resent after a replay carries a newer revision than the
    // target, so every one is asked, and the newest stored one wins.
    let stored: number | null = null;
    for (const save of lost.current) {
      const replay = await saveText(fileId, save, sitting.current);
      // Unknown yet: the next try asks again.
      if (replay.kind === "failed") return replay;
      if (replay.kind === "saved")
        stored = Math.max(
          stored ?? 0,
          replay.file.storageRevision ?? save.revision + 1,
        );
    }
    lost.current = [];
    if (stored === null) return result;
    return send(fileId, {
      ...attempt,
      key: randomClientId(),
      revision: stored,
    });
  };

  const keepAsCopy = async (bytes: Blob) => {
    const { copy, inFiles } = await uploadCopy(
      target.current?.folderId ?? null,
      current.name,
      bytes,
      file.locked ?? false,
    );
    target.current = {
      fileId: copy.id,
      folderId: copy.folderId,
      revision: copy.storageRevision ?? 0,
    };
    setCurrent({ id: copy.id, name: copy.name });
    edit?.onSaved(copy);
    toast.success(
      inFiles ? `Saved as ${copy.name} in Files` : `Saved as ${copy.name}`,
      {
        description:
          "The file changed somewhere else, so your edits went into a copy.",
      },
    );
  };

  /** Null once the bytes are stored, in the file or in a copy. */
  const save = async (bytes: Blob): Promise<SaveFailure | null> => {
    const current = target.current;
    if (!edit || !current)
      return { message: "The file isn't ready to save yet.", retry: false };
    const result = await send(current.fileId, {
      key: randomClientId(),
      revision: current.revision,
      text: bytes,
    });
    if (result.kind === "saved") {
      current.revision = result.file.storageRevision ?? current.revision + 1;
      edit.onSaved(result.file);
      return null;
    }
    if (result.kind === "failed")
      return {
        message: result.message,
        retry: Boolean(result.lost || result.retry),
      };
    // A file moved elsewhere gets its copy where it is now, never in a folder
    // it left, which may be shared.
    if (result.kind === "changed") current.folderId = result.folderId;
    try {
      await keepAsCopy(bytes);
      return null;
    } catch (error) {
      return {
        message:
          error instanceof Error
            ? error.message
            : "The copy couldn't be saved.",
        retry: false,
      };
    }
  };

  /** The file in another format, as a new file beside it. */
  const copyAs = async (bytes: Blob, ext: string) => {
    try {
      const { copy } = await uploadCopy(
        file.folderId ?? null,
        `${current.name.replace(/\.[^.]+$/, "")}.${ext}`,
        bytes,
        false,
      );
      edit?.onSaved(copy);
      return copy;
    } catch (error) {
      toast.error(
        error instanceof Error ? error.message : "The copy couldn't be made.",
      );
      return null;
    }
  };

  return { current, target, save, copyAs };
}

/** The file's bytes and revision, or null when the editor can't open it. */
async function openFile(contentUrl: string) {
  // After an iPhone shows a PDF, it answers requests for the same address from
  // its own copy, without the ETag and despite no-store. An address the viewer
  // never uses reaches the server.
  const url = new URL(contentUrl, location.href);
  url.searchParams.set("editor", "1");
  const [response, editor] = await Promise.all([
    fetch(url, { cache: "no-store" }).catch(() => null),
    // A drive without the editor files keeps office files as downloads.
    fetch(`${EDITOR}current/BUILD`, { cache: "no-store" }).catch(() => null),
  ]);
  if (!response?.ok || !editor?.ok) return null;
  try {
    // A server without the editor can answer any path with the app's page.
    if (!/^[0-9a-f]{12}$/.test((await editor.text()).trim())) return null;
    return {
      bytes: await response.arrayBuffer(),
      revision: revisionOf(response.headers.get("etag")),
    };
  } catch {
    // The connection dropped while reading.
    return null;
  }
}

type FrameMessage =
  | { kind: "onAppReady" | "onDocumentReady" | "onError" }
  | { kind: "onDocumentStateChange"; dirty: boolean }
  | { kind: "relay"; id: number; url: string }
  | { kind: "save-request" | "refused" | "save-failed" }
  | { kind: "committed"; clean: boolean }
  | { kind: "cell"; open: boolean; committed: boolean; dirty: boolean }
  | { kind: "print"; bytes: ArrayBuffer }
  | { kind: "bytes"; bytes: ArrayBuffer; fileName?: string };

// The editor's own events are JSON strings for this frame.
function editorEventOf(raw: string): FrameMessage | null {
  let message: { frameEditorId?: unknown; event?: unknown; data?: unknown };
  try {
    message = JSON.parse(raw) as typeof message;
  } catch {
    return null;
  }
  if (message.frameEditorId !== FRAME_ID) return null;
  if (message.event === "onDocumentStateChange")
    return { kind: message.event, dirty: message.data === true };
  return message.event === "onAppReady" ||
    message.event === "onDocumentReady" ||
    message.event === "onError"
    ? { kind: message.event }
    : null;
}

// Staaash's own messages, and the bytes of a save or download, are objects.
function frameMessageOf(data: Record<string, unknown>): FrameMessage | null {
  if (
    data.type === "onlyoffice-file-stream" &&
    data.buffer instanceof ArrayBuffer
  )
    return {
      kind: "bytes",
      bytes: data.buffer,
      fileName: typeof data.fileName === "string" ? data.fileName : undefined,
    };
  if (data.staaash === "relay" && typeof data.id === "number")
    return { kind: "relay", id: data.id, url: String(data.url) };
  if (data.staaash === "print" && data.bytes instanceof ArrayBuffer)
    return { kind: "print", bytes: data.bytes };
  if (data.staaash === "committed")
    return { kind: "committed", clean: data.clean === true };
  if (data.staaash === "cell")
    return {
      kind: "cell",
      open: data.open === true,
      committed: data.committed === true,
      dirty: data.dirty === true,
    };
  return data.staaash === "save-request" ||
    data.staaash === "refused" ||
    data.staaash === "save-failed"
    ? { kind: data.staaash }
    : null;
}

/** Messages from this frame only, to the latest handler. */
function useFrameMessages(
  frame: RefObject<HTMLIFrameElement | null>,
  handle: (message: FrameMessage) => void,
) {
  const handler = useRef(handle);
  handler.current = handle;
  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      if (!frame.current || event.source !== frame.current.contentWindow)
        return;
      const data: unknown = event.data;
      const message =
        typeof data === "string"
          ? editorEventOf(data)
          : data && typeof data === "object"
            ? frameMessageOf(data as Record<string, unknown>)
            : null;
      if (message) handler.current(message);
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [frame]);
}

// After a save fails for a reason that passes, the next try waits this long;
// the last wait repeats.
const RETRY_MS = [5_000, 15_000, 30_000, 60_000];

/**
 * Saves the editor's edits: after a pause, one at a time, and again after a
 * pause when edits came in during a save. Saves that failed for a reason that
 * passes try again on their own. The frame hands back the bytes it was asked
 * for.
 */
function useEditorSaves({
  readOnly,
  ext,
  editAs,
  toFrame,
  saver,
  setStatus,
}: {
  readOnly: boolean;
  ext: string;
  editAs: string | undefined;
  toFrame: (message: unknown, transfer?: Transferable[]) => void;
  saver: ReturnType<typeof useSaver>;
  setStatus: Dispatch<SetStateAction<Status>>;
}) {
  const state = useRef({
    dirty: false,
    opened: false,
    saving: false,
    // Text typed in a spreadsheet cell isn't in the document until it closes.
    cellOpen: false,
    // Failed saves in a row that try again on their own.
    failures: 0,
    retrying: false,
    // What the next bytes from the editor in this format are for. Others
    // are File > Download as.
    awaiting: null as null | {
      use: "save" | "copy" | "download";
      ext: string;
    },
    // The person asked for their edits. A save already running may lack the
    // latest ones, so they get an export of their own after it.
    download: false,
  });
  const timer = useRef<number | undefined>(undefined);
  const pending = useRef<((ok: boolean) => void)[]>([]);
  const committing = useRef<((closed: boolean) => void)[]>([]);
  const copied = useRef<((file: SavedFile | null) => void) | null>(null);

  const exportBytes = (use: "save" | "copy" | "download", as: string) => {
    state.current.awaiting = { use, ext: as };
    toFrame({ staaash: "save", ext: as });
  };

  const requestSave = () => {
    const s = state.current;
    if (readOnly || !s.opened) return;
    window.clearTimeout(timer.current);
    // The frame says when edits came in during this one; see onCommitted.
    if (s.saving || s.awaiting) return;
    s.saving = true;
    setStatus({ kind: "saving" });
    exportBytes("save", ext);
  };

  const schedule = (ms: number) => {
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(requestSave, ms);
  };

  const settle = (ok: boolean) => {
    for (const done of pending.current.splice(0)) done(ok);
  };

  const fail = ({ message, retry }: SaveFailure) => {
    const s = state.current;
    s.saving = false;
    s.retrying = retry;
    setStatus({ kind: "failed", message });
    settle(false);
    releaseDownload();
    if (!retry) return;
    schedule(RETRY_MS[Math.min(s.failures, RETRY_MS.length - 1)]);
    s.failures += 1;
  };

  /**
   * Closes an open spreadsheet cell or PDF field; false when it stays open.
   * Always asks the frame: news of the last edit may still be on its way.
   */
  const commitCell = async () => {
    if (readOnly || !state.current.opened) return true;
    return new Promise<boolean>((resolve) => {
      committing.current.push(resolve);
      toFrame({ staaash: "commit" });
    });
  };

  const onCell = (open: boolean, committed: boolean, dirty: boolean) => {
    const s = state.current;
    // What the cell held is in the document now, edited or not.
    if (dirty || (committed && s.cellOpen && !open)) s.dirty = true;
    s.cellOpen = open;
    if (committed) for (const done of committing.current.splice(0)) done(!open);
  };

  // Stored: the frame then says whether edits came in after its export.
  const finishSave = async (bytes: ArrayBuffer) => {
    const failure = await saver.save(new Blob([bytes]));
    if (failure === null) toFrame({ staaash: "saved" });
    else fail(failure);
  };

  // A download asked for during an upload waits for it: its export would
  // move the frame's save point past what the upload stores.
  const releaseDownload = () => {
    const s = state.current;
    if (s.download && !s.awaiting) exportBytes("download", ext);
  };

  const onCommitted = (clean: boolean) => {
    const s = state.current;
    s.saving = false;
    s.failures = 0;
    s.retrying = false;
    if (clean) {
      s.dirty = false;
      setStatus({ kind: "saved" });
      releaseDownload();
      // Leaving waits for the download too.
      if (!s.awaiting) settle(true);
    } else {
      setStatus({ kind: "edited" });
      // Typing on would otherwise upload the whole file over and over.
      if (pending.current.length > 0) requestSave();
      else schedule(IDLE_SAVE_MS);
      releaseDownload();
    }
  };

  /** A download is done or failed: goes on with what waited for it. */
  const afterDownload = () => {
    if (state.current.dirty) requestSave();
    else settle(true);
  };

  const onSaveFailed = (message: string) => {
    const s = state.current;
    const awaiting = s.awaiting;
    // The editor's own Print or File > Download as.
    if (!awaiting) return void toast.error(message);
    s.awaiting = null;
    if (awaiting.use !== "copy" && s.download) {
      s.download = false;
      toast.error("Your edits couldn't be downloaded.");
    }
    if (awaiting.use === "download") afterDownload();
    if (awaiting.use === "save") fail({ message, retry: false });
    if (awaiting.use === "copy") {
      toast.error("The copy couldn't be made.");
      copied.current?.(null);
      copied.current = null;
    }
  };

  const finishCopy = async (bytes: ArrayBuffer, copyExt: string) => {
    const done = copied.current;
    copied.current = null;
    done?.(await saver.copyAs(new Blob([bytes]), copyExt));
  };

  const onBytes = (bytes: ArrayBuffer, fileName: string) => {
    const s = state.current;
    const awaiting = s.awaiting;
    // A Download as in another format can finish while a save waits; its
    // bytes must never land in the file.
    if (!awaiting || !fileName.toLowerCase().endsWith(`.${awaiting.ext}`))
      return downloadBytes(bytes, fileName);
    s.awaiting = null;
    if (awaiting.use === "save") return void finishSave(bytes);
    if (awaiting.use === "copy") return void finishCopy(bytes, awaiting.ext);
    s.download = false;
    downloadBytes(bytes, saver.current.name);
    afterDownload();
  };

  const onEdited = (dirty: boolean) => {
    state.current.dirty = dirty;
    if (!dirty || readOnly) return;
    setStatus((current) =>
      current.kind === "saving" ? current : { kind: "edited" },
    );
    schedule(IDLE_SAVE_MS);
  };

  /** Saves now, with an open cell's text, as the editor's Save button does. */
  const saveNow = async () => {
    await commitCell();
    requestSave();
  };

  const unsaved = () => {
    const s = state.current;
    return s.dirty || s.saving || s.cellOpen;
  };

  /** Whether edits wait to be saved, asked from the editor itself. */
  const hasEdits = async () => !(await commitCell()) || unsaved();

  /** The editor's latest bytes as a download, saved or not. */
  const downloadEdits = async () => {
    const s = state.current;
    if (!s.opened) return;
    await commitCell();
    s.download = true;
    if (!s.saving) releaseDownload();
  };

  // The latest handlers, for listeners that live as long as the editor.
  const latest = useRef({ requestSave, commitCell });
  latest.current = { requestSave, commitCell };
  useEffect(() => {
    // A phone can drop a page soon after its tab hides.
    const onHidden = () => {
      if (document.visibilityState !== "hidden") return;
      void latest.current.commitCell().then(() => {
        if (state.current.dirty) latest.current.requestSave();
      });
    };
    const onOnline = () => {
      if (state.current.retrying) latest.current.requestSave();
    };
    document.addEventListener("visibilitychange", onHidden);
    window.addEventListener("online", onOnline);
    return () => {
      document.removeEventListener("visibilitychange", onHidden);
      window.removeEventListener("online", onOnline);
      window.clearTimeout(timer.current);
    };
  }, []);

  /** Saves what is unsaved; true when nothing is left unsaved. */
  const flush = async (): Promise<boolean> => {
    if (readOnly) return true;
    if (!(await commitCell())) return false;
    const saved = await new Promise<boolean>((resolve) => {
      const s = state.current;
      if (!unsaved() && s.awaiting?.use !== "download") return resolve(true);
      pending.current.push(resolve);
      if (!s.saving) requestSave();
    });
    // Typed while the save ran.
    return saved && (await hasEdits()) ? flush() : saved;
  };

  /** The file in its modern format, as a new file beside it. */
  const makeEditableCopy = editAs
    ? () =>
        new Promise<SavedFile | null>((resolve) => {
          const s = state.current;
          if (!s.opened || s.awaiting) return resolve(null);
          copied.current = resolve;
          exportBytes("copy", editAs);
        })
    : undefined;

  return {
    state,
    saveNow,
    onBytes,
    onCell,
    onEdited,
    onCommitted,
    onSaveFailed,
    unsaved,
    hasEdits,
    flush,
    downloadEdits,
    makeEditableCopy,
  };
}

/** Why the person's own file can't take a save from here, if it can't. */
function viewOnlyReason(read: { bytes: ArrayBuffer; revision: number | null }) {
  if (read.revision === null)
    return "Staaash couldn't tell which version this is, so edits can't be saved.";
  if (read.bytes.byteLength > DIRECT_UPLOAD_MAX_REQUEST_BYTES)
    return "Files over 128 MB can't be saved from the browser.";
}

/** Talks to the locked editor frame: opens the file's bytes, saves edits back. */
function useOfficeEditor(file: ViewerFile, edit: OfficeEdit | undefined) {
  const frame = useRef<HTMLIFrameElement>(null);
  const { editAs } = formatOf(file.name);
  // Opened once: later saves change the address, not what is on screen.
  const [contentUrl] = useState(file.contentUrl);
  const [status, setStatus] = useState<Status>({ kind: "loading" });
  const [opened, setOpened] = useState<{
    bytes: ArrayBuffer;
    setup: ReturnType<typeof editorSetup>;
    /** Why the person's own file opens read-only. */
    viewOnly?: string;
  } | null>(null);
  const readOnly = !edit || Boolean(editAs) || Boolean(opened?.viewOnly);
  const saver = useSaver(file, edit);
  const toFrame = useCallback(
    (message: unknown, transfer: Transferable[] = []) =>
      // The frame's origin is opaque, so "*" is the only target; the window
      // itself is the address.
      frame.current?.contentWindow?.postMessage(message, "*", transfer),
    [],
  );
  const saves = useEditorSaves({
    readOnly,
    ext: extensionOf(file.name),
    editAs,
    toFrame,
    saver,
    setStatus,
  });

  useEffect(() => {
    let cancelled = false;
    void openFile(contentUrl).then((read) => {
      if (cancelled) return;
      if (!read) return setStatus({ kind: "refused" });
      const viewOnly = edit ? viewOnlyReason(read) : undefined;
      saver.target.current = {
        fileId: file.id,
        folderId: file.folderId ?? null,
        revision: read.revision ?? 0,
      };
      setOpened({
        bytes: read.bytes,
        setup: editorSetup(file.name, !edit || Boolean(editAs || viewOnly)),
        viewOnly,
      });
    });
    return () => {
      cancelled = true;
    };
    // The file is fixed for this sitting; see contentUrl.
  }, [contentUrl]);

  const openDocument = () => {
    if (!opened) return;
    const { bytes, setup } = opened;
    const doc = bytes.slice(0);
    toFrame(
      { staaash: "doc", name: file.name, bytes: doc, editing: !readOnly },
      [doc],
    );
    toFrame(
      JSON.stringify({ command: "init", data: { config: setup.editorConfig } }),
    );
    toFrame(
      JSON.stringify({
        command: "openDocument",
        data: { doc: setup.document },
      }),
    );
    if (setup.kind === "pdf") {
      const pdf = bytes.slice(0);
      toFrame({ command: "openDocumentFromBinary", data: pdf }, [pdf]);
    }
  };

  // One case per message the frame sends.
  // fallow-ignore-next-line complexity
  useFrameMessages(frame, (message) => {
    switch (message.kind) {
      case "onAppReady":
        return openDocument();
      case "onDocumentReady":
        saves.state.current.opened = true;
        return setStatus({ kind: "clean" });
      case "onDocumentStateChange":
        return saves.onEdited(message.dirty);
      case "relay":
        return void relayEditorFile(message.url).then((reply) =>
          toFrame({ staaash: "relay", id: message.id, ...reply }, [reply.buf]),
        );
      case "save-request":
        return void saves.saveNow();
      case "committed":
        return saves.onCommitted(message.clean);
      case "cell":
        return saves.onCell(message.open, message.committed, message.dirty);
      case "save-failed":
        return saves.onSaveFailed("The editor couldn't export the file.");
      case "print":
        return printPdf(message.bytes);
      case "bytes":
        return saves.onBytes(message.bytes, message.fileName ?? file.name);
      case "onError":
        if (saves.state.current.opened) return;
      // A file the editor couldn't open.
      // falls through
      case "refused":
        saves.state.current.opened = false;
        return setStatus({ kind: "refused" });
    }
  });

  return {
    frame,
    status,
    src: opened?.setup.src ?? null,
    current: saver.current,
    readOnly,
    viewOnly: opened?.viewOnly,
    editAs,
    flush: saves.flush,
    unsaved: saves.unsaved,
    hasEdits: saves.hasEdits,
    saveNow: saves.saveNow,
    downloadEdits: saves.downloadEdits,
    makeEditableCopy: saves.makeEditableCopy,
  };
}

function statusView(status: Status) {
  switch (status.kind) {
    case "loading":
      return {
        icon: <LoaderCircle className="animate-spin" />,
        text: "Opening…",
      };
    case "edited":
      return { icon: <Pencil />, text: "Edited" };
    case "saving":
      return {
        icon: <LoaderCircle className="animate-spin" />,
        text: "Saving…",
      };
    case "saved":
      return { icon: <Check />, text: "Saved" };
    case "failed":
      return { icon: <CircleAlert />, text: "Not saved" };
    default:
      return null;
  }
}

function StatusLine({
  icon,
  text,
  reason,
  alert,
}: {
  icon: ReactNode;
  text: string;
  reason?: string;
  alert?: boolean;
}) {
  return (
    <span
      aria-live="polite"
      className={cn(
        "flex min-w-0 items-center gap-1.5 text-label whitespace-nowrap text-muted-foreground [&_svg]:size-3.5 [&_svg]:shrink-0",
        alert && "text-destructive-foreground",
      )}
      title={reason}
    >
      {icon}
      {text}
      {reason ? (
        <span className="truncate max-lg:hidden">· {reason}</span>
      ) : null}
    </span>
  );
}

/** Old and open formats: the file in its modern format, as a new file. */
function EditAsButton({
  editor,
  onOpenCopy,
}: {
  editor: ReturnType<typeof useOfficeEditor>;
  onOpenCopy: (file: ViewerFile) => void;
}) {
  const [copying, setCopying] = useState(false);
  const { editAs, makeEditableCopy } = editor;
  if (!editAs || !makeEditableCopy || editor.status.kind !== "clean")
    return null;
  const run = async () => {
    setCopying(true);
    const copy = await makeEditableCopy();
    setCopying(false);
    if (!copy) return;
    onOpenCopy({
      id: copy.id,
      name: copy.name,
      mimeType: "",
      viewerKind: "office",
      contentUrl: privateFileUrl(copy, "content"),
      storageRevision: copy.storageRevision ?? 0,
      folderId: copy.folderId,
    });
  };
  return (
    <Button
      disabled={copying}
      size="sm"
      variant="outline"
      onClick={() => void run()}
    >
      {copying ? (
        <LoaderCircle aria-hidden className="animate-spin" />
      ) : (
        <FilePen aria-hidden />
      )}
      Edit as .{editAs}
    </Button>
  );
}

function SaveState({ editor }: { editor: ReturnType<typeof useOfficeEditor> }) {
  if (editor.viewOnly)
    return (
      <StatusLine icon={<Eye />} reason={editor.viewOnly} text="View only" />
    );
  if (editor.readOnly) return null;
  const { status } = editor;
  const view = statusView(status);
  const failed = status.kind === "failed";
  return (
    <>
      {view ? (
        <StatusLine
          {...view}
          alert={failed}
          reason={failed ? status.message : undefined}
        />
      ) : null}
      {failed ? (
        <Button
          size="sm"
          variant="outline"
          onClick={() => void editor.saveNow()}
        >
          Try again
        </Button>
      ) : null}
    </>
  );
}

/** The stored file, or what is on screen while edits wait to be saved. */
function DownloadButton({
  editor,
  href,
}: {
  editor: ReturnType<typeof useOfficeEditor>;
  href: string;
}) {
  const run = async () => {
    if (await editor.hasEdits()) await editor.downloadEdits();
    else window.location.assign(appPath(href));
  };
  return (
    <Button
      render={<a href={appPath(href)} />}
      onClick={(event) => {
        if (editor.readOnly) return;
        event.preventDefault();
        void run();
      }}
      size="sm"
      variant="ghost"
    >
      <Download aria-hidden />
      <span className="max-sm:hidden">Download</span>
    </Button>
  );
}

// Ahead of the viewer underneath: Esc goes back here, and arrows never move to
// another file while this one is open.
function useEscapeFirst(close: () => Promise<void>) {
  const closeRef = useRef(close);
  closeRef.current = close;
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (!["Escape", "ArrowLeft", "ArrowRight"].includes(event.key)) return;
      event.preventDefault();
      if (event.key === "Escape") void closeRef.current();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, []);
}

/** The editor, or what to do instead when it can't open the file. */
function EditorFrame({
  editor,
  downloadHref,
  openInApp,
  className,
}: {
  editor: ReturnType<typeof useOfficeEditor>;
  downloadHref?: string;
  openInApp?: () => void;
  className?: string;
}) {
  if (editor.status.kind === "refused")
    return (
      <Empty className={className}>
        <EmptyHeader>
          <EmptyMedia variant="icon">
            <FileX aria-hidden />
          </EmptyMedia>
          <EmptyTitle>This file can't be opened here</EmptyTitle>
          <EmptyDescription>
            Open it in Word, Excel, PowerPoint or LibreOffice instead.
          </EmptyDescription>
        </EmptyHeader>
        <EmptyContent className="flex-row justify-center">
          {openInApp ? (
            <Button className="max-sm:hidden" size="sm" onClick={openInApp}>
              <MonitorUp aria-hidden />
              Open on this computer
            </Button>
          ) : null}
          {downloadHref ? (
            <Button
              render={<a href={appPath(downloadHref)} />}
              size="sm"
              variant="outline"
            >
              <Download aria-hidden />
              Download
            </Button>
          ) : null}
        </EmptyContent>
      </Empty>
    );
  if (!editor.src)
    return (
      <div className={cn("grid place-items-center", className)}>
        <LoaderCircle
          aria-label="Opening"
          className="size-6 animate-spin text-muted-foreground"
        />
      </div>
    );
  return (
    <iframe
      allow="clipboard-read; clipboard-write"
      className={cn("w-full border-0 bg-card", className)}
      ref={editor.frame}
      sandbox="allow-scripts allow-modals allow-downloads"
      src={editor.src}
      title="Document editor"
    />
  );
}

/**
 * The file in the browser office editor, full window. Edits save on their
 * own; Back waits for the last save.
 */
export function OfficeViewer({
  file,
  edit,
  onClose,
  onOpenCopy,
  downloadHref,
  openInApp,
}: {
  file: ViewerFile;
  edit?: OfficeEdit;
  onClose: () => void;
  /** Opens the editable copy that "Edit as" made. */
  onOpenCopy: (file: ViewerFile) => void;
  downloadHref?: (fileId: string) => string;
  openInApp?: () => void;
}) {
  const editor = useOfficeEditor(file, edit);
  const [closing, setClosing] = useState(false);
  // Once the person chose to drop their edits, the navigation that follows
  // passes.
  const left = useRef(false);
  const leaving = useRef(false);
  const decide = async () => {
    setClosing(true);
    // An editor that stops answering mid-export must not trap the person.
    const saved = await Promise.race([
      editor.flush(),
      new Promise<boolean>((resolve) =>
        window.setTimeout(() => resolve(false), LEAVE_WAIT_MS),
      ),
    ]);
    setClosing(false);
    if (saved) return true;
    left.current = await confirmAction({
      title: "Leave without saving?",
      description: "Your latest edits aren't saved.",
      confirmLabel: "Leave",
      destructive: true,
      extra: {
        label: "Download my edits",
        onClick: () => void editor.downloadEdits(),
      },
    });
    return left.current;
  };
  /** Saves the latest edits; true when nothing unsaved is lost by leaving. */
  const leave = () => {
    if (left.current) return Promise.resolve(true);
    // One Back at a time: a second press while the first waits stays put, so
    // the page never goes back twice.
    if (leaving.current) return Promise.resolve(false);
    leaving.current = true;
    return decide().finally(() => {
      leaving.current = false;
    });
  };
  const close = async () => {
    if (await leave()) onClose();
  };
  useEscapeFirst(close);
  // The browser's Back and links wait too; closing the tab asks.
  useBlocker({
    shouldBlockFn: async () => !(await leave()),
    enableBeforeUnload: editor.unsaved,
  });

  // After a conflict the copy is open: its own download, and no desktop app
  // link for it yet.
  const download = downloadHref?.(editor.current.id);
  const inApp = edit && editor.current.id === file.id ? openInApp : undefined;
  return (
    <div
      aria-label={editor.current.name}
      aria-modal
      className="fixed inset-0 z-50 flex flex-col bg-background text-foreground"
      role="dialog"
    >
      <header className="flex h-12 shrink-0 items-center gap-2 border-b border-border px-2">
        <Button
          aria-label="Back"
          // Keyboard focus starts in the editor's window, not the list behind.
          autoFocus
          size="icon"
          variant="ghost"
          onClick={() => void close()}
        >
          {closing ? (
            <LoaderCircle aria-hidden className="animate-spin" />
          ) : (
            <ArrowLeft aria-hidden />
          )}
        </Button>
        <div className="grid min-w-0 flex-1">
          <MiddleName
            className="text-body font-medium"
            name={editor.current.name}
          />
        </div>
        <SaveState editor={editor} />
        {edit ? <EditAsButton editor={editor} onOpenCopy={onOpenCopy} /> : null}
        {inApp ? (
          <Button
            className="max-sm:hidden"
            size="sm"
            variant="ghost"
            onClick={inApp}
          >
            <MonitorUp aria-hidden />
            Open on this computer
          </Button>
        ) : null}
        {download ? <DownloadButton editor={editor} href={download} /> : null}
      </header>
      <EditorFrame
        className="min-h-0 flex-1"
        downloadHref={download}
        editor={editor}
        openInApp={inApp}
      />
    </div>
  );
}

/** A shared office file, read-only, on its share page. */
export function SharedOfficeFile({
  file,
  downloadHref,
  className,
}: {
  file: ViewerFile;
  downloadHref?: string;
  className?: string;
}) {
  const editor = useOfficeEditor(file, undefined);
  return (
    <section
      className={cn(
        "flex min-h-80 overflow-hidden rounded-xl border border-border",
        className,
      )}
    >
      <EditorFrame
        className="flex-1"
        downloadHref={downloadHref}
        editor={editor}
      />
    </section>
  );
}
