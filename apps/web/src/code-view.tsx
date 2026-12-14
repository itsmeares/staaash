import { defaultKeymap, history, historyKeymap } from "@codemirror/commands";
import { RegExpCursor } from "@codemirror/search";
import {
  type ChangeSet,
  Compartment,
  EditorState,
  RangeSetBuilder,
  StateEffect,
  StateField,
  type Text,
} from "@codemirror/state";
import {
  Decoration,
  drawSelection,
  EditorView,
  keymap,
  ViewPlugin,
  type DecorationSet,
  type ViewUpdate,
} from "@codemirror/view";
import { useEffect, useImperativeHandle, useRef, type Ref } from "react";

/** total stops counting at 9,999; more says there are others past it. */
export type FindResult = { index: number; total: number; more: boolean };

export type CodeViewHandle = {
  append: (text: string) => void;
  prepend: (text: string) => void;
  /** Swaps in other text and scrolls to its start or end. */
  replace: (text: string, at: "start" | "end") => void;
  /**
   * Marks every match and moves to the first one. A step moves to the next
   * or previous one; 0 only counts again.
   */
  find: (query: string, step?: 1 | -1 | 0) => FindResult;
  focus: () => void;
  /** The document as CodeMirror holds it, with "\n" breaks. */
  doc: () => Text;
  /** The text with the file's own line breaks. */
  text: () => string;
};

const MAX_FIND_COUNT = 9999;

const theme = EditorView.theme({
  // Flex sizing lets a short file stay short and a long one scroll inside
  // a box that only has a max height, like the share page's.
  "&": {
    flex: "1 1 auto",
    minHeight: "0",
    fontSize: "13px",
    color: "var(--foreground)",
    backgroundColor: "transparent",
  },
  "&.cm-focused": { outline: "none" },
  ".cm-scroller": {
    overflow: "auto",
    minHeight: "0",
    fontFamily: "var(--font-mono)",
    lineHeight: "1.625",
  },
  ".cm-content": { padding: "12px 0" },
  ".cm-cursor, .cm-dropCursor": { borderLeftColor: "var(--foreground)" },
  ".cm-line": { padding: "0 16px" },
  "&.cm-numbered .cm-line": {
    position: "relative",
    paddingLeft: "calc(var(--digits) + 48px)",
  },
  "&.cm-numbered .cm-line::before": {
    content: "attr(data-line)",
    position: "absolute",
    left: "16px",
    width: "calc(var(--digits) + 16px)",
    textAlign: "right",
    color: "var(--muted-foreground)",
    fontVariantNumeric: "tabular-nums",
    userSelect: "none",
  },
  // Unwrapped text scrolls sideways, so the numbers stick to the left edge.
  "&.cm-numbered .cm-content:not(.cm-lineWrapping) .cm-line": {
    paddingLeft: "0",
  },
  "&.cm-numbered .cm-content:not(.cm-lineWrapping) .cm-line::before": {
    position: "sticky",
    display: "inline-block",
    left: "0",
    boxSizing: "border-box",
    width: "calc(var(--digits) + 48px)",
    padding: "0 16px",
    backgroundColor: "var(--card)",
  },
  ".cm-panels": { border: "none", backgroundColor: "transparent" },
  ".cm-searchMatch": {
    backgroundColor: "color-mix(in oklab, var(--primary) 20%, transparent)",
    borderRadius: "2px",
  },
  ".cm-searchMatch.cm-searchMatch-selected": {
    backgroundColor: "color-mix(in oklab, var(--primary) 48%, transparent)",
  },
  "&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, .cm-selectionBackground":
    { background: "color-mix(in oklab, var(--primary) 22%, transparent)" },
});

// A final line break ends the last line; it does not start a numbered one.
const numberedLines = (doc: Text) =>
  doc.lines > 1 && doc.line(doc.lines).length === 0 ? doc.lines - 1 : doc.lines;

function numberLines(view: EditorView) {
  const builder = new RangeSetBuilder<Decoration>();
  const { doc } = view.state;
  const last = numberedLines(doc);
  for (let pos = view.viewport.from; pos <= view.viewport.to;) {
    const line = doc.lineAt(pos);
    if (line.number > last) break;
    builder.add(
      line.from,
      line.from,
      Decoration.line({ attributes: { "data-line": String(line.number) } }),
    );
    pos = line.to + 1;
  }
  return builder.finish();
}

// Each number sits inside its own line, so it cannot drift from the text.
// CodeMirror's gutter drifts once a document is taller than 7 million px.
const lineNumbers = () => [
  ViewPlugin.fromClass(
    class {
      decorations: DecorationSet;
      constructor(view: EditorView) {
        this.decorations = numberLines(view);
      }
      update(update: ViewUpdate) {
        if (update.docChanged || update.viewportChanged)
          this.decorations = numberLines(update.view);
      }
    },
    { decorations: (plugin) => plugin.decorations },
  ),
  EditorView.editorAttributes.compute(["doc"], (state) => ({
    class: "cm-numbered",
    style: `--digits: ${String(numberedLines(state.doc)).length}ch`,
  })),
];

// Keeps the line the reader is on in place as text arrives. Past 7 million px
// CodeMirror scales the scrollbar, so without this a reader at the bottom
// stays at the bottom and every load starts the next one.
function insertKeepingPlace(view: EditorView, at: number, text: string) {
  const snapshot = view.scrollSnapshot();
  const change = view.state.update({ changes: { from: at, insert: text } });
  view.dispatch(change);
  // A reader at the very top is anchored on position 0, which text inserted
  // there does not move, so they would land on the new first line instead.
  const atTop = at === 0 && snapshot.value.range.from === 0;
  view.dispatch({
    effects: atTop
      ? EditorView.scrollIntoView(change.changes.mapPos(0, 1), {
          y: "start",
          yMargin: 0,
        })
      : snapshot.map(change.changes),
  });
}

type Match = { from: number; to: number };

const literal = (query: string) => query.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&");

// Matches depend on where a search starts, like "aa" in "aaa", so a search
// mid-line starts where the count's scan from the line start would stand.
// Those points are kept every 64 KB of a line, so marking far into a huge
// line scans at most that much more.
const RESUME_STEP = 64 * 1024;
const resumes = new WeakMap<
  Text,
  { query: string; line: number; at: number[] }
>();

function resumePoint(doc: Text, query: string, from: number) {
  const line = doc.lineAt(from);
  const step = Math.floor((from - line.from) / RESUME_STEP);
  if (step === 0) return line.from;
  let kept = resumes.get(doc);
  if (kept?.query !== query || kept.line !== line.from) {
    kept = { query, line: line.from, at: [line.from] };
    resumes.set(doc, kept);
  }
  const { at } = kept;
  if (step < at.length) return at[step]!;
  const edge = (index: number) => line.from + index * RESUME_STEP;
  const cursor = new RegExpCursor(
    doc,
    literal(query),
    { ignoreCase: true },
    at.at(-1)!,
    line.to,
  );
  while (at.length <= step && !cursor.next().done) {
    // The scan resumes at a match that crosses an edge, else at the edge.
    while (at.length <= step && edge(at.length) < cursor.value.to)
      at.push(Math.min(edge(at.length), cursor.value.from));
  }
  while (at.length <= step) at.push(edge(at.length));
  return at[step]!;
}

/**
 * Matches in any case from position from on. CodeMirror's plain
 * SearchCursor folds case one character at a time, which takes seconds on a
 * large file; its RegExpCursor folds per Unicode, so "Σ" also finds "ς".
 * Counting, stepping and marking all use this, so they agree on every match.
 */
function* matchesIn(
  doc: Text,
  query: string,
  from = 0,
  to = doc.length,
): Generator<Match> {
  const cursor = new RegExpCursor(
    doc,
    literal(query),
    { ignoreCase: true },
    resumePoint(doc, query, from),
    to,
  );
  while (!cursor.next().done)
    if (cursor.value.from >= from)
      yield { from: cursor.value.from, to: cursor.value.to };
}

const firstOf = (matches: Generator<Match>) =>
  matches.next().value as Match | undefined;

function lastBefore(doc: Text, query: string, limit: number) {
  let last: Match | undefined;
  for (const match of matchesIn(doc, query)) {
    if (match.from >= limit) break;
    last = match;
  }
  return last;
}

function pickMatch(
  doc: Text,
  query: string,
  { from, to }: Match,
  step?: 1 | -1,
) {
  if (step === 1)
    return (
      firstOf(matchesIn(doc, query, Math.max(to, from + 1))) ??
      firstOf(matchesIn(doc, query))
    );
  if (step === -1)
    return (
      lastBefore(doc, query, from) ?? lastBefore(doc, query, doc.length + 1)
    );
  return firstOf(matchesIn(doc, query));
}

function countMatches(doc: Text, query: string, at: number): FindResult {
  let total = 0;
  let index = 0;
  for (const match of matchesIn(doc, query)) {
    if (total === MAX_FIND_COUNT) return { index, total, more: true };
    total++;
    if (match.from === at) index = total;
  }
  return { index, total, more: false };
}

const setQuery = StateEffect.define<string>();
const findQuery = StateField.define<string>({
  create: () => "",
  update: (value, tr) =>
    tr.effects.reduce((last, e) => (e.is(setQuery) ? e.value : last), value),
});
const matchMark = Decoration.mark({ class: "cm-searchMatch" });
const selectedMark = Decoration.mark({
  class: "cm-searchMatch cm-searchMatch-selected",
});

function markMatches(view: EditorView) {
  const builder = new RangeSetBuilder<Decoration>();
  const query = view.state.field(findQuery);
  const { main } = view.state.selection;
  let next = 0;
  for (const { from, to } of view.visibleRanges) {
    if (!query) break;
    // A match length either side also marks one that crosses the edge.
    const start = Math.max(next, from - query.length + 1);
    const end = Math.min(view.state.doc.length, to + query.length);
    for (const match of matchesIn(view.state.doc, query, start, end)) {
      if (match.from >= to) break;
      const selected = match.from === main.from && match.to === main.to;
      builder.add(match.from, match.to, selected ? selectedMark : matchMark);
      next = match.to;
    }
  }
  return builder.finish();
}

// Marks the matches on screen only, so a long file stays fast.
const findMarks = [
  findQuery,
  ViewPlugin.fromClass(
    class {
      decorations: DecorationSet;
      constructor(view: EditorView) {
        this.decorations = markMatches(view);
      }
      update(update: ViewUpdate) {
        const changed =
          update.startState.field(findQuery) !== update.state.field(findQuery);
        if (
          changed ||
          update.docChanged ||
          update.viewportChanged ||
          update.selectionSet
        )
          this.decorations = markMatches(update.view);
      }
    },
    { decorations: (plugin) => plugin.decorations },
  ),
];

const wrapping = new Compartment();
const numbering = new Compartment();

// Read only, or the editor's keys and undo history.
const access = (editable: boolean) =>
  editable
    ? [history(), keymap.of([...defaultKeymap, ...historyKeymap])]
    : [
        EditorState.readOnly.of(true),
        EditorView.editable.of(false),
        // Focusable, so keyboard scrolling and select all work.
        EditorView.contentAttributes.of({ tabindex: "0" }),
      ];

/** Text with line numbers. Only the lines on screen are drawn. */
export default function CodeView({
  ref,
  text,
  wrap,
  numbered,
  onNearEdge,
  editable = false,
  onEdit,
}: {
  ref: Ref<CodeViewHandle>;
  text: string;
  wrap: boolean;
  numbered: boolean;
  /**
   * Called when the reader comes within a few screens of the top or bottom.
   * Returns whether it started loading more.
   */
  onNearEdge?: (edge: "top" | "bottom") => boolean;
  /** Set once: another value needs a new view. */
  editable?: boolean;
  /** Each change the person makes, as CodeMirror changes. */
  onEdit?: (changes: ChangeSet) => void;
}) {
  const host = useRef<HTMLDivElement>(null);
  const view = useRef<EditorView | null>(null);
  const nearEdge = useRef(onNearEdge);
  nearEdge.current = onNearEdge;
  const edited = useRef(onEdit);
  edited.current = onEdit;
  // The view is built once; later text and settings arrive as changes.
  const initial = useRef({ text, numbered, wrap, editable });
  // CodeMirror keeps "\n" breaks, so Copy gives back the file's own. Any
  // part can be the first with a break, as after one very long line.
  const crlf = useRef(false);

  useEffect(() => {
    // One trip to an edge loads one part. Right after a load the view can
    // still sit at that edge, as when CodeMirror gives up measuring a very
    // tall document, so an edge asks again only once the reader has left it.
    const ready = { top: true, bottom: true };
    // Start the next load a few screens early so it usually lands first.
    // Both edges are checked: a short view can be near both at once.
    const checkEdges = (
      { scrollTop, scrollHeight, clientHeight }: Element,
      again = false,
    ) => {
      const margin = clientHeight * 4;
      const near = {
        bottom: scrollTop + clientHeight > scrollHeight - margin,
        top: scrollTop < margin,
      };
      for (const edge of ["bottom", "top"] as const) {
        if (!near[edge]) ready[edge] = true;
        else if (ready[edge] || again) ready[edge] = !nearEdge.current?.(edge);
      }
    };
    crlf.current = initial.current.text.includes("\r\n");
    const editor = new EditorView({
      parent: host.current!,
      state: EditorState.create({
        doc: initial.current.text,
        extensions: [
          access(initial.current.editable),
          EditorView.contentAttributes.of({ "aria-label": "File text" }),
          numbering.of(initial.current.numbered ? lineNumbers() : []),
          drawSelection(),
          findMarks,
          keymap.of([
            {
              key: "Mod-a",
              run: (target) => {
                target.dispatch({
                  selection: { anchor: 0, head: target.state.doc.length },
                });
                return true;
              },
            },
          ]),
          wrapping.of(initial.current.wrap ? EditorView.lineWrapping : []),
          // Text too short to scroll sends no scroll events, so a change in
          // its height checks the edges. Only then: right after a load the
          // reader can still be at the bottom, and checking would load again.
          EditorView.updateListener.of(
            ({ geometryChanged, docChanged, changes, view: { scrollDOM } }) => {
              if (docChanged) edited.current?.(changes);
              if (
                geometryChanged &&
                scrollDOM.scrollHeight <= scrollDOM.clientHeight
              )
                checkEdges(scrollDOM, true);
            },
          ),
          theme,
        ],
      }),
    });
    view.current = editor;
    const scroller = editor.scrollDOM;
    scroller.addEventListener("scroll", () => checkEdges(scroller), {
      passive: true,
    });
    return () => editor.destroy();
  }, []);

  useEffect(() => {
    view.current?.dispatch({
      effects: wrapping.reconfigure(wrap ? EditorView.lineWrapping : []),
    });
  }, [wrap]);

  useEffect(() => {
    view.current?.dispatch({
      effects: numbering.reconfigure(numbered ? lineNumbers() : []),
    });
  }, [numbered]);

  useImperativeHandle(ref, () => ({
    append: (more) => {
      crlf.current ||= more.includes("\r\n");
      insertKeepingPlace(view.current!, view.current!.state.doc.length, more);
    },
    prepend: (more) => {
      crlf.current ||= more.includes("\r\n");
      insertKeepingPlace(view.current!, 0, more);
    },
    replace: (next, at) => {
      crlf.current = next.includes("\r\n");
      const editor = view.current!;
      editor.dispatch({
        changes: { from: 0, to: editor.state.doc.length, insert: next },
        selection: { anchor: 0 },
      });
      // A CRLF in the text becomes one break, so the document is shorter.
      const target = at === "end" ? editor.state.doc.length : 0;
      editor.dispatch({
        effects: EditorView.scrollIntoView(target, { y: at }),
      });
    },
    find: (query, step) => {
      const editor = view.current!;
      const changed = editor.state.field(findQuery) !== query;
      if (changed) editor.dispatch({ effects: setQuery.of(query) });
      if (!query) return { index: 0, total: 0, more: false };
      const { doc, selection } = editor.state;
      if (step === 0) return countMatches(doc, query, selection.main.from);
      // A new query starts at its first match, wherever the old one was.
      const target = pickMatch(
        doc,
        query,
        selection.main,
        changed ? undefined : step,
      );
      if (!target) return { index: 0, total: 0, more: false };
      editor.dispatch({
        selection: { anchor: target.from, head: target.to },
        effects: EditorView.scrollIntoView(target.from, { y: "center" }),
      });
      return countMatches(doc, query, target.from);
    },
    focus: () => view.current!.focus(),
    doc: () => view.current!.state.doc,
    text: () =>
      view.current!.state.doc.sliceString(
        0,
        undefined,
        crlf.current ? "\r\n" : "\n",
      ),
  }));

  return <div ref={host} className="flex min-h-0 flex-1 flex-col" />;
}
