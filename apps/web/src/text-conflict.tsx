import { defaultKeymap, history, historyKeymap } from "@codemirror/commands";
import { MergeView, unifiedMergeView } from "@codemirror/merge";
import { EditorState, type ChangeSet, type Extension } from "@codemirror/state";
import { EditorView, keymap } from "@codemirror/view";
import { useEffect, useImperativeHandle, useRef, type Ref } from "react";

export type ConflictHandle = {
  /** The person's text as it stands, with the file's line breaks. */
  mine: () => string;
};

const tint = (color: string, amount: number) =>
  `color-mix(in oklab, var(${color}) ${amount}%, transparent)`;

const theme = EditorView.theme({
  "&": {
    fontSize: "13px",
    color: "var(--foreground)",
    backgroundColor: "transparent",
  },
  "&.cm-focused": { outline: "none" },
  ".cm-scroller": { fontFamily: "var(--font-mono)", lineHeight: "1.625" },
  ".cm-content": { padding: "12px 0" },
  ".cm-line": { padding: "0 16px" },
  ".cm-cursor": { borderLeftColor: "var(--foreground)" },
  ".cm-gutters": { backgroundColor: "transparent", border: "none" },
  ".cm-changedLine": { backgroundColor: tint("--success", 10) },
  ".cm-changedText": { background: tint("--success", 28) },
  ".cm-deletedChunk, .cm-merge-a .cm-changedLine": {
    backgroundColor: tint("--destructive", 10),
  },
  ".cm-deletedChunk .cm-deletedText, .cm-merge-a .cm-changedText": {
    background: tint("--destructive", 26),
  },
  ".cm-changeGutter": { width: "3px", paddingLeft: "0" },
  ".cm-merge-b .cm-changedLineGutter": { background: "var(--success)" },
  ".cm-merge-a .cm-changedLineGutter, .cm-deletedLineGutter": {
    background: "var(--destructive)",
  },
  ".cm-collapsedLines": {
    background: "var(--color-hover)",
    color: "var(--muted-foreground)",
    padding: "4px 16px",
    fontFamily: "var(--font-sans)",
  },
  ".cm-merge-revert": { width: "28px" },
  ".cm-merge-revert button": {
    cursor: "pointer",
    color: "var(--muted-foreground)",
    background: "transparent",
    border: "none",
    fontSize: "16px",
  },
  ".cm-merge-revert button:hover": { color: "var(--foreground)" },
  ".cm-deletedChunk .cm-chunkButtons button[name]": {
    cursor: "pointer",
    border: "1px solid var(--border)",
    borderRadius: "6px",
    background: "var(--card)",
    color: "var(--foreground)",
    padding: "1px 8px",
    marginRight: "6px",
    fontFamily: "var(--font-sans)",
  },
});

const shared: Extension[] = [EditorView.lineWrapping, theme];
const editing: Extension[] = [
  history(),
  keymap.of([...defaultKeymap, ...historyKeymap]),
  EditorView.contentAttributes.of({ "aria-label": "Your version" }),
  // The phone view's buttons; "Accept" and "Reject" don't say which text stays.
  EditorState.phrases.of({ Accept: "Keep mine", Reject: "Use saved" }),
];
// Long unchanged stretches fold away, so the changes are what you see.
const collapse = { margin: 3, minSize: 6 };

/**
 * The saved file beside the person's text. Wide screens show both sides,
 * with arrows that take a change from the saved side; phones show one
 * column where each change can be kept or undone.
 */
export default function ConflictCompare({
  ref,
  mine,
  theirs,
  busy,
  onEdit,
}: {
  ref: Ref<ConflictHandle>;
  mine: string;
  theirs: string;
  /** A save is running: nothing changes until it is back. */
  busy: boolean;
  /** Changes to the person's text, so the draft keeps them. */
  onEdit: (changes: ChangeSet) => void;
}) {
  const host = useRef<HTMLDivElement>(null);
  const edited = useRef(onEdit);
  edited.current = onEdit;
  const result = useRef<() => EditorView | null>(() => null);
  const initial = useRef({ mine, theirs });
  const crlf = useRef(mine.includes("\r\n") || theirs.includes("\r\n"));

  useEffect(() => {
    const { mine: ours, theirs: saved } = initial.current;
    const mineEditing = [
      ...editing,
      EditorView.updateListener.of((update) => {
        if (update.docChanged) edited.current(update.changes);
      }),
    ];
    const narrow = window.matchMedia("(max-width: 639px)").matches;
    if (narrow) {
      const view = new EditorView({
        parent: host.current!,
        state: EditorState.create({
          doc: ours,
          extensions: [
            ...shared,
            ...mineEditing,
            unifiedMergeView({ original: saved, collapseUnchanged: collapse }),
          ],
        }),
      });
      result.current = () => view;
      return () => view.destroy();
    }
    const merge = new MergeView({
      parent: host.current!,
      a: {
        doc: saved,
        extensions: [
          ...shared,
          EditorState.readOnly.of(true),
          EditorView.editable.of(false),
          EditorView.contentAttributes.of({ "aria-label": "Saved version" }),
          // The arrow between the sides; "Revert" doesn't say what it does.
          EditorState.phrases.of({
            "Revert this chunk": "Use this part of the saved version",
          }),
        ],
      },
      b: { doc: ours, extensions: [...shared, ...mineEditing] },
      revertControls: "a-to-b",
      collapseUnchanged: collapse,
    });
    result.current = () => merge.b;
    return () => merge.destroy();
  }, []);

  useImperativeHandle(ref, () => ({
    mine: () =>
      result
        .current()!
        .state.doc.sliceString(0, undefined, crlf.current ? "\r\n" : "\n"),
  }));

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="grid shrink-0 grid-cols-2 border-b border-border text-label text-muted-foreground max-sm:hidden">
        <span className="px-4 py-1.5">Saved version</span>
        <span className="border-l border-border px-4 py-1.5">Your version</span>
      </div>
      <div
        ref={host}
        className="min-h-0 flex-1 overflow-auto [&_.cm-mergeView]:min-h-full"
        inert={busy}
      />
    </div>
  );
}
