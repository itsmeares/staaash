import {
  ArrowDownToLine,
  ArrowUpToLine,
  Check,
  Copy,
  PencilLine,
  RefreshCw,
  Search,
  WrapText,
} from "lucide-react";
import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useEffectEvent,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";

import { Button } from "@staaash/ui/components/button";
import { Tabs, TabsList, TabsTab } from "@staaash/ui/components/tabs";
import { toast } from "@staaash/ui/components/toast";
import { FileChangedNotice } from "@/components/file-list/file-changed-notice";
import { COPY_FAILED, copyText } from "@/lib/clipboard";
import { formatBytes } from "@/lib/format-bytes";
import { useFileChanged } from "@/lib/use-file-changed";
import type { CodeViewHandle } from "./code-view";
import { dropDraft, readDraft } from "./text-drafts";
import {
  EDIT_MAX_BYTES,
  FORMATTED_MAX_BYTES,
  isCsvName,
  isMarkdown,
  revisionOf,
} from "./text-editing";
import { FindField, useFindShortcut } from "./text-find";
import {
  readTextToEdit,
  type EditStart,
  type TextEditOptions,
} from "./text-requests";

// Only text files pay for the viewer, and only markdown for the renderer.
const CodeView = lazy(() => import("./code-view"));
const MarkdownView = lazy(() => import("./markdown-view"));
const CsvTable = lazy(() => import("./csv-table"));
const TextEditor = lazy(() => import("./text-editor"));

// The first part arrives in a few seconds on a slow phone link; more parts
// load as the reader scrolls.
const PART_BYTES = 4 * 1024 * 1024;
// Past this the tab holds too much; the rest is a download away.
const MAX_LOADED_BYTES = 64 * 1024 * 1024;

const NEWLINE = 10;
const RETURN = 13;

type Part = {
  text: string;
  start: number;
  end: number;
  size: number;
  /** The file's revision, so parts from two versions are never joined. */
  version: string | null;
};

/** Index after the last whole UTF-8 character, so a cut never splits one. */
function wholeCharsEnd(bytes: Uint8Array) {
  let lead = bytes.length - 1;
  while (lead > 0 && (bytes[lead]! & 0xc0) === 0x80) lead--;
  const byte = bytes[lead] ?? 0;
  const length = byte >= 0xf0 ? 4 : byte >= 0xe0 ? 3 : byte >= 0xc0 ? 2 : 1;
  return lead + length > bytes.length ? lead : bytes.length;
}

/**
 * Where a part kept from its start ends: after its last line break, or after
 * whole characters when it is one long line.
 */
function keptEnd(bytes: Uint8Array) {
  const cut = bytes.lastIndexOf(NEWLINE);
  const end = cut > 0 ? cut + 1 : wholeCharsEnd(bytes);
  // A final CR can start a CRLF, so it waits for its LF in the next part.
  // Split up, each half would be a line break of its own.
  return end > 1 && bytes[end - 1] === RETURN ? end - 1 : end;
}

/** Index of the first byte that starts a UTF-8 character. */
function wholeCharsStart(bytes: Uint8Array) {
  let first = 0;
  while (first < bytes.length && (bytes[first]! & 0xc0) === 0x80) first++;
  return first;
}

/**
 * Bytes [start, end) of the file, cut to whole lines on the side that is not
 * kept. A part whose only line break sits on the kept edge is one long line,
 * and a line cut would leave nothing, so it is cut to whole characters.
 */
async function fetchPart(
  href: string,
  { start, end, keep }: { start: number; end: number; keep: "start" | "end" },
): Promise<Part> {
  // The browser's cache joins a cached range with a changed file's answer and
  // hands back fewer bytes than asked, as after a save.
  const response = await fetch(href, {
    cache: "no-store",
    headers: { range: `bytes=${start}-${end - 1}` },
  });
  const version = response.headers.get("etag");
  // An empty file has no byte 0 to start a range at.
  if (response.status === 416)
    return { text: "", start: 0, end: 0, size: 0, version };
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  let bytes = new Uint8Array(await response.arrayBuffer());
  const total = /\/(\d+)$/.exec(response.headers.get("content-range") ?? "");
  const size =
    response.status === 206 && total ? Number(total[1]) : bytes.length;
  if (response.status !== 206) start = 0;
  end = start + bytes.length;
  if (keep === "start" && end < size) {
    bytes = bytes.subarray(0, keptEnd(bytes));
    end = start + bytes.length;
  }
  if (keep === "end" && start > 0) {
    const cut = bytes.indexOf(NEWLINE);
    const from =
      cut >= 0 && cut < bytes.length - 1 ? cut + 1 : wholeCharsStart(bytes);
    bytes = bytes.subarray(from);
    start += from;
  }
  // A byte order mark only marks the start of the file. Later it is text.
  const decoder = new TextDecoder("utf-8", { ignoreBOM: start > 0 });
  return { text: decoder.decode(bytes), start, end, size, version };
}

function useFirstPart(href: string) {
  const [part, setPart] = useState<Part | null | "failed">(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    // Only the latest request may set the part.
    let latest = true;
    fetchPart(href, { start: 0, end: PART_BYTES, keep: "start" })
      .then((next) => latest && setPart(next))
      .catch(() => latest && setPart("failed"));
    return () => {
      latest = false;
    };
  }, [href, attempt]);
  const retry = () => {
    setPart(null);
    setAttempt((count) => count + 1);
  };
  return [part, retry] as const;
}

function CopyButton({ text }: { text: () => string }) {
  const [copied, setCopied] = useState(false);
  const label = copied ? "Copied" : "Copy";
  return (
    <Button
      aria-label={label}
      size="sm"
      variant="ghost-muted"
      onClick={async () => {
        try {
          await copyText(text());
        } catch {
          toast.error(COPY_FAILED);
          return;
        }
        setCopied(true);
        setTimeout(() => setCopied(false), 1500);
      }}
    >
      {copied ? <Check aria-hidden /> : <Copy aria-hidden />}
      <span className="max-sm:hidden">{label}</span>
    </Button>
  );
}

const Note = ({ children }: { children: string }) => (
  <p className="m-0 p-6 text-muted-foreground">{children}</p>
);

/**
 * Text files: a code view with line numbers; markdown opens formatted and
 * CSV as a table. With `edit`, the file can be edited and saved.
 */
export function TextFileViewer({
  contentHref,
  mimeType,
  name,
  edit,
}: {
  contentHref: string;
  mimeType: string;
  name: string;
  edit?: TextEditOptions;
}) {
  // The view and the loaded range belong to one file, so another file starts
  // a new viewer rather than reusing this one.
  return (
    <TextFile
      contentHref={contentHref}
      edit={edit}
      key={contentHref}
      mimeType={mimeType}
      name={name}
    />
  );
}

/** Locked keeps no draft: one made before the file moved in goes. */
async function draftToOffer({ fileId, locked }: TextEditOptions) {
  if (!locked) return readDraft(fileId);
  await dropDraft(fileId);
  return null;
}

/** Reads the whole file and any draft of it, ready for the editor. */
function useEditStart(
  contentHref: string,
  edit: TextEditOptions | undefined,
  onDone: () => void,
) {
  const [editing, setEditing] = useState<EditStart | null>(null);
  const [starting, setStarting] = useState(false);
  const begin = async () => {
    if (!edit || starting) return;
    setStarting(true);
    try {
      const read = await readTextToEdit(contentHref);
      if ("gone" in read) toast.error("This file is no longer here.");
      else if ("reason" in read) toast.error(read.reason);
      else
        setEditing({
          revision: read.revision,
          base: read.text,
          draft: await draftToOffer(edit),
        });
    } catch {
      toast.error("The file couldn't be opened for editing. Try again.");
    } finally {
      setStarting(false);
    }
  };
  const asked = useRef(false);
  const startOnOpen = useEffectEvent(() => {
    if (!edit?.start || asked.current) return;
    asked.current = true;
    void begin();
  });
  // Only the first open asks; Edit in the toolbar asks after that.
  useEffect(() => startOnOpen(), []);
  const exit = () => {
    setEditing(null);
    onDone();
  };
  return { editing, starting, begin, exit };
}

function TextFile({
  contentHref,
  mimeType,
  name,
  edit,
}: {
  contentHref: string;
  mimeType: string;
  name: string;
  edit?: TextEditOptions;
}) {
  const [first, retry] = useFirstPart(contentHref);
  // Back from the editor, the view reads the file again.
  const session = useEditStart(contentHref, edit, retry);
  // Only the person's own files: a share link visitor has no live updates.
  const changed = useFileChanged({
    fileId: edit?.fileId ?? "",
    revision: first && first !== "failed" ? revisionOf(first.version) : null,
    enabled: Boolean(edit) && !session.editing,
  });
  if (edit && session.editing)
    return (
      <Suspense fallback={<Note>Loading…</Note>}>
        <TextEditor
          contentHref={contentHref}
          edit={edit}
          mimeType={mimeType}
          name={name}
          start={session.editing}
          onExit={session.exit}
        />
      </Suspense>
    );
  if (first === "failed")
    return (
      <div className="flex flex-wrap items-center gap-2 p-6 text-muted-foreground">
        This file could not be loaded.
        <Button size="sm" variant="ghost-muted" onClick={retry}>
          <RefreshCw aria-hidden />
          Try again
        </Button>
      </div>
    );
  if (first === null) return <Note>Loading…</Note>;
  // The toolbar and status bar wait for the view too, so nothing they do can
  // reach a view that is not there yet.
  return (
    <Suspense fallback={<Note>Loading…</Note>}>
      <LoadedText
        contentHref={contentHref}
        editing={
          edit
            ? {
                starting: session.starting,
                tooLarge: first.size > EDIT_MAX_BYTES,
                begin: () => void session.begin(),
              }
            : null
        }
        first={first}
        mimeType={mimeType}
        name={name}
        notice={
          changed ? (
            <FileChangedNotice className="m-3 mb-0 w-auto" onAction={retry} />
          ) : null
        }
      />
    </Suspense>
  );
}

type LoadStatus = "idle" | "loading" | "failed" | "changed";

/** Which bytes of the file the view holds, and loading the parts around them. */
function useParts(
  contentHref: string,
  first: Part,
  view: RefObject<CodeViewHandle | null>,
) {
  const { size } = first;
  const [range, setRange] = useState({ start: 0, end: first.end });
  // Scroll events can arrive before React renders a new range, so the
  // actions read this instead of the rendered one.
  const held = useRef(range);
  const place = (next: typeof range) => {
    held.current = next;
    setRange(next);
  };
  const [status, setStatus] = useState<LoadStatus>("idle");
  // State lags a render behind, and scrolling asks many times per frame.
  const loading = useRef(false);
  const retryLast = useRef(() => {});
  // Read by scroll events, which can arrive before a failure or a change
  // renders.
  const failed = useRef(false);
  const changed = useRef(false);
  // The next part is a whole one or the rest of the file, so the last few
  // bytes still load when they fit under the limit.
  const canLoad = ({ start, end }: typeof range, edge: "top" | "bottom") => {
    const more =
      edge === "bottom"
        ? Math.min(PART_BYTES, size - end)
        : Math.min(PART_BYTES, start);
    return more > 0 && end - start + more <= MAX_LOADED_BYTES;
  };
  const full = !canLoad(range, "top") && !canLoad(range, "bottom");

  const load = async (
    request: Parameters<typeof fetchPart>[1],
    apply: (part: Part) => void,
  ) => {
    if (loading.current || changed.current) return;
    loading.current = true;
    failed.current = false;
    setStatus("loading");
    try {
      const part = await fetchPart(contentHref, request);
      const same = part.version === first.version;
      if (same) apply(part);
      changed.current = !same;
      setStatus(same ? "idle" : "changed");
    } catch {
      retryLast.current = () => void load(request, apply);
      failed.current = true;
      setStatus("failed");
    } finally {
      loading.current = false;
    }
  };
  const loadMore = () => {
    const { start, end } = held.current;
    return load(
      { start: end, end: end + PART_BYTES, keep: "start" },
      (part) => {
        view.current?.append(part.text);
        place({ start, end: part.end });
      },
    );
  };
  const loadEarlier = () => {
    const { start, end } = held.current;
    return load(
      { start: Math.max(0, start - PART_BYTES), end: start, keep: "end" },
      (part) => {
        view.current?.prepend(part.text);
        place({ start: part.start, end });
      },
    );
  };
  const jumpToEnd = () =>
    load(
      { start: Math.max(0, size - PART_BYTES), end: size, keep: "end" },
      (part) => {
        view.current?.replace(part.text, "end");
        place({ start: part.start, end: part.end });
      },
    );
  const backToStart = () =>
    load({ start: 0, end: PART_BYTES, keep: "start" }, (part) => {
      view.current?.replace(part.text, "start");
      place({ start: 0, end: part.end });
    });
  const onNearEdge = (edge: "top" | "bottom") => {
    // After a failure only Try again loads, so the failed request is kept.
    if (
      failed.current ||
      loading.current ||
      changed.current ||
      !canLoad(held.current, edge)
    )
      return false;
    void (edge === "bottom" ? loadMore() : loadEarlier());
    return true;
  };

  return {
    range,
    size,
    status,
    full,
    whole: range.start === 0 && range.end >= size,
    retry: () => retryLast.current(),
    jump: range.start === 0 ? jumpToEnd : backToStart,
    onNearEdge,
  };
}

const STATUS_NOTES: Record<LoadStatus, string | null> = {
  idle: null,
  loading: "Loading more…",
  failed: "Could not load more.",
  changed: "This file changed. Reopen it to see the new version.",
};

/** How much of the file is loaded, under text that is not all there. */
function StatusBar({ parts }: { parts: ReturnType<typeof useParts> }) {
  const { range, size, status, full } = parts;
  if (parts.whole) return null;
  const fromStart = range.start === 0;
  const note =
    STATUS_NOTES[status] ??
    (full ? "Download the file to see the rest." : null);
  return (
    <div className="flex min-h-11 shrink-0 flex-wrap items-center gap-x-1 border-t border-border px-3 py-1.5 text-label text-muted-foreground">
      <span className="px-1 tabular-nums max-sm:basis-full sm:flex-1">
        <span className="whitespace-nowrap">
          {fromStart ? "First" : "Last"} {formatBytes(range.end - range.start)}{" "}
          of {formatBytes(size)}
        </span>
        {note ? `. ${note}` : null}
      </span>
      {status === "failed" ? (
        <Button size="sm" variant="ghost-muted" onClick={parts.retry}>
          <RefreshCw aria-hidden />
          Try again
        </Button>
      ) : null}
      <Button
        disabled={status === "loading" || status === "changed"}
        size="sm"
        variant="ghost-muted"
        onClick={parts.jump}
      >
        {fromStart ? (
          <ArrowDownToLine aria-hidden />
        ) : (
          <ArrowUpToLine aria-hidden />
        )}
        {fromStart ? "Jump to end" : "Back to start"}
      </Button>
    </div>
  );
}

/** Can be shown formatted: markdown up to its limit, and any CSV. */
// A table needs the whole file in its first part: loading more parts only
// works in Source, and the two would show different text.
const hasFormatted = (name: string, mimeType: string, size: number) =>
  isCsvName(name)
    ? size <= PART_BYTES
    : isMarkdown(name, mimeType) && size <= FORMATTED_MAX_BYTES;

/**
 * Formatted or Source for markdown, Table or Source for CSV, or why only
 * Source is offered.
 */
function ShowAs({
  name,
  mimeType,
  size,
  mode,
  onMode,
}: {
  name: string;
  mimeType: string;
  size: number;
  mode: Mode;
  onMode: (mode: Mode) => void;
}) {
  if (!isMarkdown(name, mimeType) && !isCsvName(name)) return null;
  if (!hasFormatted(name, mimeType, size))
    return (
      <span className="truncate px-1">
        {isCsvName(name)
          ? "Too large to show as a table"
          : "Too large to show formatted"}
      </span>
    );
  return (
    <Tabs
      value={mode}
      onValueChange={(next) => {
        if (next === "formatted" || next === "source") onMode(next);
      }}
    >
      <TabsList aria-label="Show as" size="sm">
        <TabsTab value="formatted">
          {isCsvName(name) ? "Table" : "Formatted"}
        </TabsTab>
        <TabsTab value="source">Source</TabsTab>
      </TabsList>
    </Tabs>
  );
}

type EditButton = {
  starting: boolean;
  /** Over the editor's limit: shown, but says why it can't be used. */
  tooLarge: boolean;
  begin: () => void;
};

type Mode = "formatted" | "source";

/** Show as, Find, Wrap, Copy and Edit; the find field takes Show as's place. */
function Toolbar({
  copy,
  editing,
  find,
  mode,
  mimeType,
  name,
  size,
  wrap,
  onFind,
  onMode,
  onWrap,
}: {
  copy: () => string;
  editing: EditButton | null;
  find: Parameters<typeof FindField>[0] | null;
  mode: Mode;
  mimeType: string;
  name: string;
  size: number;
  wrap: boolean;
  onFind: () => void;
  onMode: (mode: Mode) => void;
  onWrap: () => void;
}) {
  const source = mode === "source";
  return (
    <div className="flex h-11 shrink-0 items-center gap-1 border-b border-border px-3 text-label text-muted-foreground">
      {find ? (
        <FindField {...find} />
      ) : (
        <>
          <ShowAs
            mimeType={mimeType}
            mode={mode}
            name={name}
            size={size}
            onMode={onMode}
          />
          <span className="flex-1" />
          {source ? (
            <Button
              aria-label="Find"
              size="sm"
              variant="ghost-muted"
              onClick={onFind}
            >
              <Search aria-hidden />
              <span className="max-sm:hidden">Find</span>
            </Button>
          ) : null}
        </>
      )}
      {source ? (
        <Button
          aria-label="Wrap"
          aria-pressed={wrap}
          size="sm"
          variant="ghost-muted"
          onClick={onWrap}
        >
          <WrapText aria-hidden />
          <span className="max-sm:hidden">Wrap</span>
        </Button>
      ) : null}
      <CopyButton text={copy} />
      {editing ? (
        <Button
          disabled={editing.tooLarge}
          loading={editing.starting}
          size="sm"
          title={
            editing.tooLarge
              ? "Files over 16 MB can't be edited here"
              : undefined
          }
          variant="outline"
          onClick={editing.begin}
        >
          <PencilLine aria-hidden />
          Edit
        </Button>
      ) : null}
    </div>
  );
}

/** Markdown as a page, or a CSV file as a table. */
function Formatted({
  name,
  text,
  partial,
}: {
  name: string;
  text: string;
  partial: boolean;
}) {
  if (isCsvName(name))
    return <CsvTable name={name} partial={partial} text={text} />;
  return (
    <div className="min-h-0 flex-1 overflow-auto">
      <MarkdownView text={text} />
    </div>
  );
}

function LoadedText({
  contentHref,
  editing,
  first,
  mimeType,
  name,
  notice,
}: {
  contentHref: string;
  editing: EditButton | null;
  first: Part;
  mimeType: string;
  name: string;
  notice: ReactNode;
}) {
  const [mode, setMode] = useState<Mode>(
    hasFormatted(name, mimeType, first.size) ? "formatted" : "source",
  );
  const [wrap, setWrap] = useState(true);
  const [finding, setFinding] = useState(false);
  const view = useRef<CodeViewHandle>(null);
  const findInput = useRef<HTMLInputElement>(null);
  const root = useRef<HTMLDivElement>(null);
  const parts = useParts(contentHref, first, view);
  const source = mode === "source";
  const openFind = useCallback(() => setFinding(true), []);
  useFindShortcut(source, root, findInput, openFind);

  const closeFind = () => {
    setFinding(false);
    view.current?.find("");
  };

  return (
    <div ref={root} className="flex min-h-0 w-full flex-col" data-text-viewer>
      <Toolbar
        copy={() => view.current?.text() ?? first.text}
        editing={editing}
        find={
          finding && source
            ? {
                input: findInput,
                view,
                loaded: parts.range,
                partial: !parts.whole,
                onClose: closeFind,
              }
            : null
        }
        mode={mode}
        mimeType={mimeType}
        name={name}
        size={first.size}
        wrap={wrap}
        onFind={openFind}
        onMode={setMode}
        onWrap={() => setWrap((value) => !value)}
      />
      {notice}
      <div className="flex min-h-0 flex-1 flex-col">
        {source ? (
          <CodeView
            numbered={parts.range.start === 0}
            ref={view}
            text={first.text}
            wrap={wrap}
            onNearEdge={parts.onNearEdge}
          />
        ) : (
          <Formatted name={name} partial={!parts.whole} text={first.text} />
        )}
      </div>
      <StatusBar parts={parts} />
    </div>
  );
}
