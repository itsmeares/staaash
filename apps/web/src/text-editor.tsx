import { ChangeSet, Text } from "@codemirror/state";
import { useBlocker } from "@tanstack/react-router";
import { Save, Search, WrapText } from "lucide-react";
import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
  type RefObject,
} from "react";

import { Button } from "@staaash/ui/components/button";
import { Tabs, TabsList, TabsTab } from "@staaash/ui/components/tabs";
import { toast } from "@staaash/ui/components/toast";
import { cn } from "@staaash/ui/utils";
import { confirmAction } from "@/components/confirm-dialog";

import { randomClientId } from "@/lib/client-id";

import CodeView, { type CodeViewHandle } from "./code-view";
import type { ConflictHandle } from "./text-conflict";
import { dropDraft, saveDraft, type TextDraft } from "./text-drafts";
import { FORMATTED_MAX_BYTES, isCsvName, isMarkdown } from "./text-editing";
import { FindField, useFindShortcut } from "./text-find";
import {
  readTextToEdit,
  saveText,
  uploadText,
  type EditStart,
  type SaveResult,
  type TextEditOptions,
} from "./text-requests";

const ConflictCompare = lazy(() => import("./text-conflict"));
const MarkdownView = lazy(() => import("./markdown-view"));
const CsvTable = lazy(() => import("./csv-table"));

/** What the editor shows: the text, and the saved file it started from. */
type Shown = { key: number; text: string; base: string; revision: number };

type Conflict = {
  /** A new compare mounts for each new saved text. */
  key: number;
  mine: string;
  /** Null when the file went to Trash or away. */
  theirs: { revision: number; text: string } | null;
  folderId: string | null;
};

type Layout = "edit" | "split" | "preview";

const LAYOUT_KEY = "staaash:text-edit-layout";
// Edits are written to the draft after this much quiet, not per key.
const DRAFT_PAUSE_MS = 1000;
const PREVIEW_PAUSE_MS = 400;
// A table shows its first rows, so the preview reads only the start.
const CSV_PREVIEW_CHARS = 2 * 1024 * 1024;

const asLayout = (value: unknown): Layout | null =>
  value === "edit" || value === "split" || value === "preview" ? value : null;

const readLayout = (): Layout => {
  try {
    return asLayout(localStorage.getItem(LAYOUT_KEY)) ?? "split";
  } catch {
    // No storage, as in some private windows: the default it is.
    return "split";
  }
};

const previewLimit = (name: string) =>
  isCsvName(name) ? CSV_PREVIEW_CHARS : FORMATTED_MAX_BYTES;
const previewOf = (name: string, text: string) => ({
  text: text.slice(0, previewLimit(name)),
  length: text.length,
});

const lineBreakOf = (text: string) => (text.includes("\r\n") ? "\r\n" : "\n");
const toDoc = (text: string) => Text.of(text.split(/\r\n|\r|\n/));

/** The draft's text, or null if it no longer fits its base. */
function draftText(draft: TextDraft) {
  try {
    return ChangeSet.fromJSON(draft.changes)
      .apply(toDoc(draft.base))
      .sliceString(0, undefined, lineBreakOf(draft.base));
  } catch {
    return null;
  }
}

const narrowQuery = "(max-width: 639px)";
const subscribeNarrow = (notify: () => void) => {
  const query = window.matchMedia(narrowQuery);
  query.addEventListener("change", notify);
  return () => query.removeEventListener("change", notify);
};
const useNarrow = () =>
  useSyncExternalStore(
    subscribeNarrow,
    () => window.matchMedia(narrowQuery).matches,
    () => false,
  );

const confirmDiscard = (name: string) =>
  confirmAction({
    title: "Discard unsaved changes?",
    description: `Your changes to ${name} will be lost.`,
    confirmLabel: "Discard",
    destructive: true,
  });

const savedAt = (time: number) =>
  new Date(time).toLocaleString(undefined, {
    dateStyle: "medium",
    timeStyle: "short",
  });

/** How the editor opens: on the saved file, or on a draft's text. */
type Opening =
  | { kind: "saved" }
  | { kind: "restore"; text: string; changes: ChangeSet }
  /** revision: the older file the draft was made on. */
  | { kind: "compare"; text: string; revision: number };

const openingText = (opening: Opening, start: EditStart) =>
  opening.kind === "restore" ? opening.text : start.base;

/** Changes from the saved file to the text the editor opens with. */
function openingChanges(opening: Opening, start: EditStart) {
  if (opening.kind === "saved") return null;
  if (opening.kind === "restore") return opening.changes;
  // A draft on an older file: the person's whole text replaces the saved one.
  const length = toDoc(start.base).length;
  return ChangeSet.of(
    { from: 0, to: length, insert: toDoc(opening.text) },
    length,
  );
}

/** Bring back or discard a draft found when the editor opens. */
function DraftChoice({
  draft,
  current,
  fileId,
  onChoose,
}: {
  draft: TextDraft;
  /** The draft was made on the file as it is now. */
  current: boolean;
  fileId: string;
  onChoose: (opening: Opening) => void;
}) {
  const discard = () => {
    // Only as shown: a newer draft from another tab stays.
    void dropDraft(fileId, draft.id, draft.write);
    onChoose({ kind: "saved" });
  };
  const take = () => {
    const text = draftText(draft);
    if (text === null) return discard();
    onChoose(
      current
        ? { kind: "restore", text, changes: ChangeSet.fromJSON(draft.changes) }
        : { kind: "compare", text, revision: draft.revision },
    );
  };
  return (
    <div className="grid flex-1 place-content-center gap-4 p-6 text-center">
      <div className="grid max-w-sm gap-1">
        <p className="m-0 font-medium">You have unsaved changes</p>
        <p className="m-0 text-label text-muted-foreground">
          {current
            ? `They're from ${savedAt(draft.savedAt)}, kept in this browser.`
            : `They're from ${savedAt(draft.savedAt)}, made before this file changed. Compare them with the saved file.`}
        </p>
      </div>
      <div className="flex justify-center gap-2">
        <Button variant="outline" onClick={discard}>
          Discard
        </Button>
        <Button onClick={take}>{current ? "Restore" : "Compare"}</Button>
      </div>
    </div>
  );
}

/** The file as it renders: formatted markdown, or a CSV table. */
function Preview({
  name,
  text,
  tooLarge,
  partial,
}: {
  name: string;
  text: string;
  tooLarge: boolean;
  partial: boolean;
}) {
  if (tooLarge)
    return (
      <p className="m-0 p-6 text-muted-foreground">
        Too large to preview while editing.
      </p>
    );
  return (
    <Suspense fallback={null}>
      {isCsvName(name) ? (
        <CsvTable name={name} partial={partial} text={text} />
      ) : (
        <MarkdownView className="mx-auto max-w-[68ch] px-6 py-6" text={text} />
      )}
    </Suspense>
  );
}

const statusOf = (saving: boolean, dirty: boolean, justSaved: boolean) => {
  if (saving) return "Saving…";
  if (dirty) return "Unsaved changes";
  return justSaved ? "Saved" : "";
};

/** Edit, Split or Preview, remembered in this browser, and line wrap. */
function useEditLayout(name: string, mimeType: string) {
  const previewable = isMarkdown(name, mimeType) || isCsvName(name);
  const [layout, setLayout] = useState(readLayout);
  const [wrap, setWrap] = useState(true);
  const toggleWrap = () => setWrap((value) => !value);
  const narrow = useNarrow();
  const choose = (next: Layout) => {
    setLayout(next);
    try {
      localStorage.setItem(LAYOUT_KEY, next);
    } catch {
      // Not remembered, that's all.
    }
  };
  // Split doesn't fit a phone, so it edits there.
  const shown: Layout =
    !previewable || (narrow && layout === "split") ? "edit" : layout;
  return { previewable, shown, choose, wrap, toggleWrap };
}

/** Ctrl+S or ⌘S saves, wherever the focus is. */
function useSaveShortcut(save: () => Promise<void>) {
  const latest = useRef(save);
  latest.current = save;
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key.toLowerCase() !== "s" || event.altKey) return;
      if (!event.ctrlKey && !event.metaKey) return;
      event.preventDefault();
      void latest.current();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, []);
}

/**
 * What is unsaved, and the draft kept of it in this browser. The text the
 * edit started from is written once; after that only the edits are, after a
 * pause in typing.
 */
function useEditSession({
  fileId,
  name,
  locked,
  start,
  opening,
  view,
  onShow,
}: {
  fileId: string;
  name: string;
  locked: boolean;
  start: EditStart;
  opening: Opening;
  view: RefObject<CodeViewHandle | null>;
  /** New text took the editor's place. */
  onShow: (text: string) => void;
}) {
  const [dirty, setDirty] = useState(opening.kind !== "saved");
  const [shown, setShown] = useState<Shown>({
    key: 0,
    text: openingText(opening, start),
    base: start.base,
    revision: start.revision,
  });
  // Read by callbacks that outlive a render.
  const session = useRef({
    base: start.base,
    baseDoc: null as Text | null,
    // Until the compare is settled, a draft keeps the older revision, so a
    // reload offers the compare again instead of a plain restore.
    revision: opening.kind === "compare" ? opening.revision : start.revision,
    /** Changes from base to the person's text; null when there are none. */
    changes: openingChanges(opening, start),
    /** Names this base in the draft store; a new base gets a new id. */
    draftId: randomClientId(),
    /** The draft this editor opened from, which settling the work also clears. */
    opened: opening.kind === "saved" ? null : start.draft,
    saving: false,
    dirty: opening.kind !== "saved",
  });
  const draftTimer = useRef<ReturnType<typeof setTimeout>>(undefined);

  const markDirty = (value: boolean) => {
    session.current.dirty = value;
    setDirty(value);
  };
  // Only this editor's draft: another tab may keep its own of the file.
  const dropStored = async (id = session.current.draftId) => {
    // A write queued after the delete would bring the draft back.
    cancelDraft();
    await dropDraft(fileId, id);
    const opened = session.current.opened;
    // Only as read: a newer write from another tab stays.
    if (opened) await dropDraft(fileId, opened.id, opened.write);
  };
  const cancelDraft = () => clearTimeout(draftTimer.current);
  const scheduleDraft = () => {
    cancelDraft();
    draftTimer.current = setTimeout(() => void writeDraft(), DRAFT_PAUSE_MS);
  };

  const writeDraft = async () => {
    const current = session.current;
    if (current.saving) return scheduleDraft();
    current.baseDoc ??= toDoc(current.base);
    const changes = current.changes;
    // Undone back to the saved text: nothing is unsaved.
    if (!changes || changes.empty || view.current?.doc().eq(current.baseDoc)) {
      current.changes = null;
      markDirty(false);
      await dropStored();
      return;
    }
    if (locked) return;
    await saveDraft(fileId, {
      id: current.draftId,
      revision: current.revision,
      base: current.base,
      changes: changes.toJSON(),
    });
  };

  const onEdit = (changes: ChangeSet) => {
    const current = session.current;
    current.changes = current.changes
      ? current.changes.compose(changes)
      : changes;
    if (!current.dirty) markDirty(true);
    scheduleDraft();
  };

  useEffect(() => () => clearTimeout(draftTimer.current), []);

  // Back, a link, another file or closing the viewer: ask first. Closing the
  // tab gets the browser's own question, and the draft stays.
  useBlocker({
    shouldBlockFn: async () => {
      if (!session.current.dirty) return false;
      const discard = await confirmDiscard(name);
      if (discard) await dropStored();
      return !discard;
    },
    enableBeforeUnload: () => session.current.dirty,
  });

  /** Shows new text as the saved file, with nothing unsaved. */
  const showSaved = (text: string, revision: number) => {
    cancelDraft();
    Object.assign(session.current, {
      base: text,
      baseDoc: null,
      revision,
      changes: null,
      draftId: randomClientId(),
    });
    markDirty(false);
    setShown((last) => ({ key: last.key + 1, text, base: text, revision }));
    onShow(text);
  };

  return {
    session,
    dirty,
    shown,
    markDirty,
    onEdit,
    scheduleDraft,
    dropStored,
    showSaved,
  };
}

/** Folds edits made while a save ran into the ones it didn't save. */
const mergeChanges = (before: ChangeSet | null, during: ChangeSet | null) =>
  before && during ? before.compose(during) : (before ?? during);

/** Where the file is now, for a copy of the person's text. */
const folderAfter = (result: SaveResult, fallback: string | null) =>
  result.kind === "changed" ? result.folderId : fallback;

type EditSessionState = ReturnType<typeof useEditSession>;

/** Saves over the revision the edit started from, or opens the compare. */
function useSave({
  fileId,
  folderId,
  contentHref,
  view,
  edits,
  onSaved,
  initialConflict,
}: {
  fileId: string;
  folderId: string | null;
  contentHref: string;
  view: RefObject<CodeViewHandle | null>;
  edits: EditSessionState;
  onSaved: TextEditOptions["onSaved"];
  initialConflict: Conflict | null;
}) {
  const [saving, setSaving] = useState(false);
  const [justSaved, setJustSaved] = useState(false);
  const [conflict, setConflict] = useState(initialConflict);

  /**
   * Reads the saved file, then shows it beside the person's text. The text is
   * taken only once the read is back, so typing during the read is kept, and
   * a failed read leaves the screen as it was.
   */
  const openConflict = async (mine: () => string, target: string | null) => {
    try {
      const read = await readTextToEdit(contentHref);
      setConflict((last) => ({
        key: (last?.key ?? 0) + 1,
        mine: mine(),
        theirs: "text" in read ? read : null,
        folderId: target,
      }));
    } catch {
      toast.error("The saved file couldn't be read. Try again.");
    }
  };

  const save = async () => {
    const current = edits.session.current;
    const handle = view.current;
    if (current.saving || !handle) return;
    const text = handle.text();
    const savedDoc = handle.doc();
    // Typing goes on while the save runs; those edits stay unsaved after it.
    const before = current.changes;
    current.changes = null;
    current.saving = true;
    setSaving(true);
    const result = await saveText(fileId, current.revision, text);
    if (result.kind !== "saved") {
      current.saving = false;
      setSaving(false);
      current.changes = mergeChanges(before, current.changes);
      if (result.kind === "failed") return void toast.error(result.message);
      return openConflict(() => handle.text(), folderAfter(result, folderId));
    }
    const storedId = current.draftId;
    Object.assign(current, {
      base: text,
      baseDoc: savedDoc,
      revision: result.file.storageRevision ?? current.revision + 1,
      draftId: randomClientId(),
    });
    await edits.dropStored(storedId);
    current.saving = false;
    setSaving(false);
    const pending = current.changes as ChangeSet | null;
    const unsaved = Boolean(pending && !pending.empty);
    edits.markDirty(unsaved);
    // Typed during the save: kept as a draft like any other edit.
    if (unsaved) edits.scheduleDraft();
    setJustSaved(true);
    onSaved(result.file);
  };

  return {
    saving,
    setSaving,
    justSaved,
    setJustSaved,
    conflict,
    setConflict,
    openConflict,
    save,
  };
}

/** Save mine, save as a copy, or discard mine, while the compare shows. */
function useConflictActions({
  saver,
  edits,
  fileId,
  name,
  mimeType,
  onSaved,
  onExit,
}: {
  saver: ReturnType<typeof useSave>;
  edits: EditSessionState;
  fileId: string;
  name: string;
  mimeType: string;
  onSaved: TextEditOptions["onSaved"];
  onExit: () => void;
}) {
  const { conflict, setConflict, setSaving } = saver;
  const compare = useRef<ConflictHandle>(null);
  const session = edits.session.current;

  /**
   * One action at a time, held until the screen shows its outcome, so Ctrl+S
   * during a copy or a click during a refresh can't start a second one.
   */
  const busy = async (action: () => Promise<void>) => {
    if (session.saving) return;
    session.saving = true;
    setSaving(true);
    try {
      await action();
    } finally {
      session.saving = false;
      setSaving(false);
    }
  };

  const keepMine = () =>
    busy(async () => {
      const mine = compare.current?.mine();
      const theirs = conflict?.theirs;
      if (mine === undefined || !theirs) return;
      const result = await saveText(fileId, theirs.revision, mine);
      if (result.kind === "failed") return void toast.error(result.message);
      if (result.kind !== "saved")
        return saver.openConflict(
          () => compare.current?.mine() ?? mine,
          folderAfter(result, conflict.folderId),
        );
      await edits.dropStored();
      setConflict(null);
      edits.showSaved(mine, result.file.storageRevision ?? theirs.revision + 1);
      saver.setJustSaved(true);
      onSaved(result.file);
    });

  const saveCopy = () =>
    busy(async () => {
      if (!conflict) return;
      // With the file gone there is no compare, only the text kept for it.
      const mine = compare.current?.mine() ?? conflict.mine;
      try {
        const copy = await uploadText({
          folderId: conflict.folderId,
          name,
          text: mine,
          mimeType,
          conflict: "safeRename",
        });
        await edits.dropStored();
        edits.markDirty(false);
        toast.success(`Saved as ${copy.name}`);
        onSaved(copy);
        onExit();
      } catch (error) {
        toast.error(
          error instanceof Error
            ? error.message
            : "The copy couldn't be saved.",
        );
      }
    });

  const discardMine = () =>
    busy(async () => {
      if (!conflict) return;
      await edits.dropStored();
      setConflict(null);
      if (conflict.theirs)
        return edits.showSaved(conflict.theirs.text, conflict.theirs.revision);
      edits.markDirty(false);
      onExit();
    });

  useSaveShortcut(conflict ? keepMine : saver.save);
  return { compare, keepMine, saveCopy, discardMine };
}

/** The rendered preview, refreshed after a pause in typing. */
function usePreviewText(
  name: string,
  initialText: string,
  view: RefObject<CodeViewHandle | null>,
) {
  const [preview, setPreview] = useState(() => previewOf(name, initialText));
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const refresh = useCallback(() => {
    const doc = view.current?.doc();
    if (!doc) return;
    setPreview({
      text: doc.sliceString(0, previewLimit(name)),
      length: doc.length,
    });
  }, [name, view]);
  useEffect(() => () => clearTimeout(timer.current), []);
  const schedule = () => {
    clearTimeout(timer.current);
    timer.current = setTimeout(refresh, PREVIEW_PAUSE_MS);
  };
  const show = (text: string) => setPreview(previewOf(name, text));
  return { preview, refresh, schedule, show };
}

/** The find field, opened by Find or Ctrl+F while the editor shows. */
function useEditorFind(
  editorShown: boolean,
  view: RefObject<CodeViewHandle | null>,
) {
  const root = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const [finding, setFinding] = useState(false);
  // Typing changes the matches; the count is taken again after a pause.
  const [edits, setEdits] = useState(0);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const open = useCallback(() => setFinding(true), []);
  useFindShortcut(editorShown, root, input, open);
  const close = () => {
    setFinding(false);
    view.current?.find("");
  };
  const edited = () => {
    if (!finding) return;
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setEdits((count) => count + 1), 300);
  };
  return {
    root,
    input,
    finding: finding && editorShown,
    edits,
    open,
    close,
    edited,
  };
}

/** A draft made before the file changed opens as a compare. */
const conflictFrom = (
  opening: Opening,
  start: EditStart,
  folderId: string | null,
): Conflict | null =>
  opening.kind === "compare"
    ? {
        key: 0,
        mine: opening.text,
        theirs: { revision: start.revision, text: start.base },
        folderId,
      }
    : null;

function LayoutTabs({
  value,
  onChange,
}: {
  value: Layout;
  onChange: (next: Layout) => void;
}) {
  return (
    <Tabs
      value={value}
      onValueChange={(next) => {
        const layout = asLayout(next);
        if (layout) onChange(layout);
      }}
    >
      <TabsList aria-label="Layout" size="sm">
        <TabsTab value="edit">Edit</TabsTab>
        <TabsTab className="max-sm:hidden" value="split">
          Split
        </TabsTab>
        <TabsTab value="preview">Preview</TabsTab>
      </TabsList>
    </Tabs>
  );
}

function EditToolbar({
  find,
  tabs,
  status,
  editorShown,
  wrap,
  canSave,
  saving,
  onFind,
  onWrap,
  onDone,
  onSave,
}: {
  /** The find field while finding; it takes the toolbar's start. */
  find: ReactNode;
  tabs: ReactNode;
  status: string;
  editorShown: boolean;
  wrap: boolean;
  canSave: boolean;
  saving: boolean;
  onFind: () => void;
  onWrap: () => void;
  onDone: () => void;
  onSave: () => void;
}) {
  return (
    <div className="flex h-11 shrink-0 items-center gap-1 border-b border-border px-3 text-label text-muted-foreground">
      {find ?? (
        <>
          {tabs}
          <span className="flex-1" />
          <span aria-live="polite" className="truncate px-1 max-sm:hidden">
            {status}
          </span>
          {editorShown ? (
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
      {editorShown ? (
        <Button
          aria-label="Wrap"
          aria-pressed={wrap}
          // Phones always wrap: the toolbar has no room for it.
          className="max-sm:hidden"
          size="sm"
          variant="ghost-muted"
          onClick={onWrap}
        >
          <WrapText aria-hidden />
          <span className="max-sm:hidden">Wrap</span>
        </Button>
      ) : null}
      <Button size="sm" variant="ghost-muted" onClick={onDone}>
        Done
      </Button>
      <Button disabled={!canSave} loading={saving} size="sm" onClick={onSave}>
        <Save aria-hidden />
        Save
      </Button>
    </div>
  );
}

function ConflictBar({
  gone,
  saving,
  onDiscard,
  onCopy,
  onKeep,
}: {
  /** The file went to Trash or away, so only a copy can keep the text. */
  gone: boolean;
  saving: boolean;
  onDiscard: () => void;
  onCopy: () => void;
  onKeep: () => void;
}) {
  return (
    <div className="flex min-h-11 shrink-0 flex-wrap items-center gap-x-2 gap-y-1 border-b border-border px-3 py-1.5 text-label">
      <span className="min-w-0 flex-1 font-medium max-sm:basis-full">
        {gone
          ? "This file was deleted while you were editing."
          : "This file changed while you were editing."}
      </span>
      <Button
        className="max-sm:flex-1"
        disabled={saving}
        size="sm"
        variant="ghost-muted"
        onClick={onDiscard}
      >
        {gone ? "Discard mine" : "Use saved version"}
      </Button>
      <Button
        className="max-sm:flex-1"
        disabled={saving}
        size="sm"
        variant="outline"
        onClick={onCopy}
      >
        {gone ? "Save as a copy" : "Keep both"}
      </Button>
      {gone ? null : (
        <Button
          className="max-sm:flex-1"
          loading={saving}
          size="sm"
          onClick={onKeep}
        >
          <Save aria-hidden />
          Save mine
        </Button>
      )}
    </div>
  );
}

function ConflictBody({
  conflict,
  compare,
  busy,
  onEdit,
}: {
  conflict: Conflict;
  compare: RefObject<ConflictHandle | null>;
  busy: boolean;
  onEdit: (changes: ChangeSet) => void;
}) {
  if (!conflict.theirs)
    return (
      <p className="m-0 p-6 text-muted-foreground">
        Your text is still here. Save it as a copy, or discard it.
      </p>
    );
  return (
    <Suspense fallback={null}>
      <ConflictCompare
        busy={busy}
        key={conflict.key}
        mine={conflict.mine}
        ref={compare}
        theirs={conflict.theirs.text}
        onEdit={onEdit}
      />
    </Suspense>
  );
}

/** The editor, with the preview beside it or in its place. */
function EditPane({
  name,
  layout,
  shown,
  preview,
  wrap,
  view,
  onEdit,
}: {
  name: string;
  layout: Layout;
  shown: Shown;
  preview: { text: string; length: number };
  wrap: boolean;
  view: RefObject<CodeViewHandle | null>;
  onEdit: (changes: ChangeSet) => void;
}) {
  // A new text, as after a save or a restore, takes the focus again.
  useEffect(() => view.current?.focus(), [view, shown.key]);
  return (
    <div
      className="flex min-h-0 flex-1"
      // The viewer widens for two columns.
      data-split={layout === "split" ? "" : undefined}
    >
      {/* Hidden, not removed, so the text and its undo history stay. */}
      <div
        className={cn(
          "flex min-h-0 min-w-0 flex-1 flex-col",
          layout === "preview" && "hidden",
        )}
      >
        <CodeView
          editable
          key={shown.key}
          numbered
          ref={view}
          text={shown.text}
          wrap={wrap}
          onEdit={onEdit}
        />
      </div>
      {layout === "edit" ? null : (
        <div
          className={cn(
            "flex min-h-0 min-w-0 flex-1 flex-col overflow-auto",
            layout === "split" && "border-l border-border",
          )}
          data-text-preview
        >
          <Preview
            name={name}
            partial={preview.length > preview.text.length}
            text={preview.text}
            tooLarge={!isCsvName(name) && preview.length > FORMATTED_MAX_BYTES}
          />
        </div>
      )}
    </div>
  );
}

type EditorProps = {
  contentHref: string;
  edit: TextEditOptions;
  mimeType: string;
  name: string;
  start: EditStart;
  onExit: () => void;
};

/**
 * Edits a text file and saves it over the same file, as long as nobody
 * changed it meanwhile. Unsaved edits stay in this browser until saved or
 * discarded; leaving with unsaved edits asks first. A draft left from
 * before is restored, compared or discarded before the editor opens.
 */
export default function TextEditor(props: EditorProps) {
  const { draft, revision } = props.start;
  const [opening, setOpening] = useState<Opening | null>(
    draft ? null : { kind: "saved" },
  );
  if (!opening && draft)
    return (
      <div className="flex min-h-0 w-full flex-col" data-text-viewer>
        <DraftChoice
          current={draft.revision === revision}
          draft={draft}
          fileId={props.edit.fileId}
          onChoose={setOpening}
        />
      </div>
    );
  return <EditSession {...props} opening={opening ?? { kind: "saved" }} />;
}

function EditSession({
  contentHref,
  edit,
  mimeType,
  name,
  start,
  opening,
  onExit,
}: EditorProps & { opening: Opening }) {
  const { fileId, folderId, locked, onSaved } = edit;
  const view = useRef<CodeViewHandle>(null);
  const preview = usePreviewText(name, openingText(opening, start), view);
  const layout = useEditLayout(name, mimeType);
  const edits = useEditSession({
    fileId,
    name,
    locked,
    start,
    opening,
    view,
    onShow: preview.show,
  });
  const saver = useSave({
    fileId,
    folderId,
    contentHref,
    view,
    edits,
    onSaved,
    initialConflict: conflictFrom(opening, start, folderId),
  });
  const { saving, conflict } = saver;
  const { compare, keepMine, saveCopy, discardMine } = useConflictActions({
    saver,
    edits,
    fileId,
    name,
    mimeType,
    onSaved,
    onExit,
  });
  const editorShown = !conflict && layout.shown !== "preview";
  const find = useEditorFind(editorShown, view);

  const onEdit = (changes: ChangeSet) => {
    edits.onEdit(changes);
    find.edited();
    saver.setJustSaved(false);
    if (layout.previewable) preview.schedule();
  };

  const exit = async () => {
    if (edits.session.current.dirty && !(await confirmDiscard(name))) return;
    edits.markDirty(false);
    await edits.dropStored();
    onExit();
  };

  const chooseLayout = (next: Layout) => {
    layout.choose(next);
    if (next !== "edit") preview.refresh();
  };

  const findField = find.finding ? (
    <FindField
      input={find.input}
      loaded={`${edits.shown.key}:${find.edits}`}
      partial={false}
      view={view}
      onClose={find.close}
    />
  ) : null;
  const tabs = layout.previewable ? (
    <LayoutTabs value={layout.shown} onChange={chooseLayout} />
  ) : null;

  return (
    <div
      ref={find.root}
      className="flex min-h-0 w-full flex-col"
      data-text-viewer
    >
      {conflict ? (
        <ConflictBar
          gone={!conflict.theirs}
          saving={saving}
          onCopy={() => void saveCopy()}
          onDiscard={() => void discardMine()}
          onKeep={() => void keepMine()}
        />
      ) : (
        <EditToolbar
          canSave={edits.dirty}
          editorShown={editorShown}
          find={findField}
          saving={saving}
          status={statusOf(saving, edits.dirty, saver.justSaved)}
          tabs={tabs}
          wrap={layout.wrap}
          onDone={() => void exit()}
          onFind={find.open}
          onSave={() => void saver.save()}
          onWrap={layout.toggleWrap}
        />
      )}
      {conflict ? (
        <ConflictBody
          busy={saving}
          compare={compare}
          conflict={conflict}
          onEdit={edits.onEdit}
        />
      ) : (
        <EditPane
          layout={layout.shown}
          name={name}
          preview={preview.preview}
          shown={edits.shown}
          view={view}
          wrap={layout.wrap}
          onEdit={onEdit}
        />
      )}
    </div>
  );
}
