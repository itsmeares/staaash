import {
  findNext,
  findPrevious,
  getSearchQuery,
  openSearchPanel,
  search,
  SearchCursor,
  SearchQuery,
  setSearchQuery,
} from "@codemirror/search";
import {
  Compartment,
  EditorState,
  RangeSetBuilder,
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
  /** Marks every match; step moves to the next or previous one. */
  find: (query: string, step?: 1 | -1) => FindResult;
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
  view.dispatch({ effects: snapshot.map(change.changes) });
}

const wrapping = new Compartment();
const numbering = new Compartment();

/** Read-only text with line numbers. Only the lines on screen are drawn. */
export default function CodeView({
  ref,
  text,
  wrap,
  numbered,
  onNearEdge,
}: {
  ref: Ref<CodeViewHandle>;
  text: string;
  wrap: boolean;
  numbered: boolean;
  /** Called while the reader is a few screens from the top or bottom. */
  onNearEdge: (edge: "top" | "bottom") => void;
}) {
  const host = useRef<HTMLDivElement>(null);
  const view = useRef<EditorView | null>(null);
  const nearEdge = useRef(onNearEdge);
  nearEdge.current = onNearEdge;
  // The view is built once; later text and settings arrive as changes.
  const initial = useRef({ text, numbered, wrap });

  useEffect(() => {
    const editor = new EditorView({
      parent: host.current!,
      state: EditorState.create({
        doc: initial.current.text,
        extensions: [
          EditorState.readOnly.of(true),
          EditorView.editable.of(false),
          // Focusable, so keyboard scrolling and select all work.
          EditorView.contentAttributes.of({ tabindex: "0" }),
          numbering.of(initial.current.numbered ? lineNumbers() : []),
          drawSelection(),
          // The toolbar's find field drives search. Matches are only marked
          // while a panel is open, so an empty one stays open behind it.
          search({
            createPanel: () => ({ dom: document.createElement("div") }),
            scrollToMatch: (range) =>
              EditorView.scrollIntoView(range, { y: "center" }),
          }),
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
          theme,
        ],
      }),
    });
    view.current = editor;
    // Start the next load a few screens early so it usually lands first.
    const onScroll = () => {
      const { scrollTop, scrollHeight, clientHeight } = editor.scrollDOM;
      const margin = clientHeight * 4;
      if (scrollTop + clientHeight > scrollHeight - margin)
        nearEdge.current("bottom");
      else if (scrollTop < margin) nearEdge.current("top");
    };
    editor.scrollDOM.addEventListener("scroll", onScroll, { passive: true });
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
    append: (more) =>
      insertKeepingPlace(view.current!, view.current!.state.doc.length, more),
    prepend: (more) => insertKeepingPlace(view.current!, 0, more),
    replace: (next, at) => {
      const editor = view.current!;
      editor.dispatch({
        changes: { from: 0, to: editor.state.doc.length, insert: next },
        selection: { anchor: 0 },
        effects: EditorView.scrollIntoView(at === "end" ? next.length : 0, {
          y: at,
        }),
      });
    },
    find: (query, step) => {
      const editor = view.current!;
      openSearchPanel(editor);
      if (getSearchQuery(editor.state).search !== query)
        editor.dispatch({
          effects: setSearchQuery.of(new SearchQuery({ search: query })),
        });
      if (!query) return { index: 0, total: 0, more: false };
      if (step === 1) findNext(editor);
      else if (step === -1) findPrevious(editor);
      else {
        editor.dispatch({ selection: { anchor: 0 } });
        findNext(editor);
      }
      const at = editor.state.selection.main.from;
      const cursor = new SearchCursor(
        editor.state.doc,
        query,
        0,
        editor.state.doc.length,
        (x) => x.toLowerCase(),
      );
      let total = 0;
      let index = 0;
      while (!cursor.next().done && total < MAX_FIND_COUNT) {
        total++;
        if (cursor.value.from === at) index = total;
      }
      return { index, total, more: total >= MAX_FIND_COUNT };
    },
    text: () => view.current!.state.doc.toString(),
  }));

  return <div ref={host} className="flex min-h-0 flex-1 flex-col" />;
}
