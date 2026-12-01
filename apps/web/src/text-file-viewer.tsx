import {
  ArrowDownToLine,
  ArrowUpToLine,
  Check,
  ChevronDown,
  ChevronUp,
  Copy,
  RefreshCw,
  Search,
  WrapText,
  X,
} from "lucide-react";
import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useRef,
  useState,
  type RefObject,
} from "react";

import { Button } from "@staaash/ui/components/button";
import { Input } from "@staaash/ui/components/input";
import { Tabs, TabsList, TabsTab } from "@staaash/ui/components/tabs";
import { copyText } from "@/lib/clipboard";
import { formatBytes } from "@/lib/format-bytes";
import type { CodeViewHandle, FindResult } from "./code-view";

// Only text files pay for the viewer, and only markdown for the renderer.
const CodeView = lazy(() => import("./code-view"));
const MarkdownView = lazy(() => import("./markdown-view"));

const isMarkdown = (name: string) => /\.(md|markdown|mdown)$/i.test(name);

// The first part arrives in a few seconds on a slow phone link; more parts
// load as the reader scrolls.
const PART_BYTES = 4 * 1024 * 1024;
// Past this the tab holds too much; the rest is a download away.
const MAX_LOADED_BYTES = 64 * 1024 * 1024;
// Reading markdown slows down faster than it grows: 3 s at 256 KB, 24 s at 1 MB.
const FORMATTED_MAX_BYTES = 256 * 1024;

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
  const response = await fetch(href, {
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
        await copyText(text()).catch(() => undefined);
        setCopied(true);
        setTimeout(() => setCopied(false), 1500);
      }}
    >
      {copied ? <Check aria-hidden /> : <Copy aria-hidden />}
      <span className="max-sm:hidden">{label}</span>
    </Button>
  );
}

const NO_MATCHES: FindResult = { index: 0, total: 0, more: false };

function findStatus({ index, total, more }: FindResult, partial: boolean) {
  if (!total) return partial ? "Not in loaded text" : "No matches";
  const count = `${total.toLocaleString()}${more ? "+" : ""}`;
  return index ? `${index.toLocaleString()} of ${count}` : `${count} found`;
}

function FindField({
  input,
  view,
  loaded,
  partial,
  onClose,
}: {
  input: RefObject<HTMLInputElement | null>;
  view: RefObject<CodeViewHandle | null>;
  /** Changes when a part is added, so the count is taken again. */
  loaded: unknown;
  /** Only part of the file is loaded, and find only sees that part. */
  partial: boolean;
  onClose: () => void;
}) {
  const [query, setQuery] = useState("");
  const [result, setResult] = useState(NO_MATCHES);
  useEffect(() => {
    const timer = setTimeout(
      () => setResult(view.current?.find(query) ?? NO_MATCHES),
      150,
    );
    return () => clearTimeout(timer);
  }, [query, view]);
  const latestQuery = useRef(query);
  latestQuery.current = query;
  useEffect(() => {
    if (latestQuery.current)
      setResult(view.current?.find(latestQuery.current, 0) ?? NO_MATCHES);
  }, [loaded, view]);
  const step = (direction: 1 | -1) =>
    setResult(view.current?.find(query, direction) ?? result);
  return (
    <div className="flex min-w-0 flex-1 items-center gap-1">
      <Input
        ref={input}
        aria-label="Find in file"
        autoFocus
        className="max-w-64"
        placeholder={partial ? "Find in loaded text" : "Find in file"}
        size="sm"
        type="search"
        value={query}
        onChange={(event) => setQuery(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Enter") {
            event.preventDefault();
            step(event.shiftKey ? -1 : 1);
          } else if (event.key === "Escape") {
            // Handled here, so the viewer window stays open.
            event.preventDefault();
            onClose();
          }
        }}
      />
      <span
        aria-live="polite"
        className="min-w-16 px-1 whitespace-nowrap text-muted-foreground tabular-nums"
      >
        {query ? findStatus(result, partial) : ""}
      </span>
      <Button
        aria-label="Previous match"
        disabled={!result.total}
        size="icon-sm"
        variant="ghost-muted"
        onClick={() => step(-1)}
      >
        <ChevronUp aria-hidden />
      </Button>
      <Button
        aria-label="Next match"
        disabled={!result.total}
        size="icon-sm"
        variant="ghost-muted"
        onClick={() => step(1)}
      >
        <ChevronDown aria-hidden />
      </Button>
      <Button
        aria-label="Close find"
        size="icon-sm"
        variant="ghost-muted"
        onClick={onClose}
      >
        <X aria-hidden />
      </Button>
    </div>
  );
}

const Note = ({ children }: { children: string }) => (
  <p className="m-0 p-6 text-muted-foreground">{children}</p>
);

/** Text files: a code view with line numbers; markdown opens formatted. */
export function TextFileViewer({
  contentHref,
  name,
}: {
  contentHref: string;
  name: string;
}) {
  // The view and the loaded range belong to one file, so another file starts
  // a new viewer rather than reusing this one.
  return <TextFile contentHref={contentHref} key={contentHref} name={name} />;
}

function TextFile({
  contentHref,
  name,
}: {
  contentHref: string;
  name: string;
}) {
  const [first, retry] = useFirstPart(contentHref);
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
      <LoadedText contentHref={contentHref} first={first} name={name} />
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
    if (failed.current || !canLoad(held.current, edge)) return;
    void (edge === "bottom" ? loadMore() : loadEarlier());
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

// The browser's find only sees the lines on screen, so Ctrl+F opens ours.
// Pressed again in our field, it reaches the browser.
function useFindShortcut(
  enabled: boolean,
  root: RefObject<HTMLElement | null>,
  input: RefObject<HTMLInputElement | null>,
  open: () => void,
) {
  useEffect(() => {
    if (!enabled) return;
    const onKey = (event: KeyboardEvent) => {
      const { target } = event;
      const shortcut =
        event.key === "f" &&
        (event.ctrlKey || event.metaKey) &&
        !event.altKey &&
        !event.shiftKey;
      // Typing in another field on the page keeps the browser's find.
      const otherField =
        target instanceof HTMLElement &&
        !root.current?.contains(target) &&
        (target.isContentEditable || target.matches("input, textarea, select"));
      if (!shortcut || otherField || target === input.current) return;
      event.preventDefault();
      open();
      input.current?.focus();
      input.current?.select();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [enabled, root, input, open]);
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

/** Formatted or Source for markdown, or why only Source is offered. */
function ShowAs({
  name,
  size,
  mode,
  onMode,
}: {
  name: string;
  size: number;
  mode: Mode;
  onMode: (mode: Mode) => void;
}) {
  if (!isMarkdown(name)) return null;
  if (size > FORMATTED_MAX_BYTES)
    return <span className="truncate px-1">Too large to show formatted</span>;
  return (
    <Tabs
      value={mode}
      onValueChange={(next) => {
        if (next === "formatted" || next === "source") onMode(next);
      }}
    >
      <TabsList aria-label="Show as" size="sm">
        <TabsTab value="formatted">Formatted</TabsTab>
        <TabsTab value="source">Source</TabsTab>
      </TabsList>
    </Tabs>
  );
}

type Mode = "formatted" | "source";

/** Show as, Find, Wrap and Copy; the find field takes Show as's place. */
function Toolbar({
  copy,
  find,
  mode,
  name,
  size,
  wrap,
  onFind,
  onMode,
  onWrap,
}: {
  copy: () => string;
  find: Parameters<typeof FindField>[0] | null;
  mode: Mode;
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
          <ShowAs mode={mode} name={name} size={size} onMode={onMode} />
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
    </div>
  );
}

function LoadedText({
  contentHref,
  first,
  name,
}: {
  contentHref: string;
  first: Part;
  name: string;
}) {
  const [mode, setMode] = useState<Mode>(
    isMarkdown(name) && first.size <= FORMATTED_MAX_BYTES
      ? "formatted"
      : "source",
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
        name={name}
        size={first.size}
        wrap={wrap}
        onFind={openFind}
        onMode={setMode}
        onWrap={() => setWrap((value) => !value)}
      />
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
          <div className="min-h-0 flex-1 overflow-auto">
            <MarkdownView text={first.text} />
          </div>
        )}
      </div>
      {parts.whole ? null : <StatusBar parts={parts} />}
    </div>
  );
}
