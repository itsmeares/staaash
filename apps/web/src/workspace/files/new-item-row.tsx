import { useEffect, useRef, useState, type KeyboardEvent } from "react";

import { getRenameSelectionEnd } from "@/components/file-list/list-model";
import { submitStorageMutationPost } from "@/src/storage-mutation-submit";
import { resolveUploadMimeType } from "@staaash/config/media-types";
import { uploadText } from "@/src/text-requests";
import { Button } from "@staaash/ui/components/button";
import {
  Drawer,
  DrawerPanel,
  DrawerPopup,
  DrawerTitle,
} from "@staaash/ui/components/drawer";
import { Input } from "@staaash/ui/components/input";
import { appPath } from "@/lib/app-path";
import { reachServer } from "@/lib/reach-server";
import { NameField } from "@/components/file-list/name-field";

export type NewItemKind =
  | "folder"
  | "text"
  | "markdown"
  | "document"
  | "spreadsheet"
  | "presentation";

/** A kind from a link or an event, or null when it names none. */
export const asNewItemKind = (value: unknown): NewItemKind | null =>
  typeof value === "string" && Object.hasOwn(KINDS, value)
    ? (value as NewItemKind)
    : null;

const KINDS = {
  folder: { name: "Untitled folder", title: "New folder", label: "Folder" },
  text: { name: "Untitled.txt", title: "New text file", label: "File" },
  markdown: {
    name: "Untitled.md",
    title: "New Markdown file",
    label: "File",
  },
  document: {
    name: "Untitled.docx",
    title: "New document",
    label: "File",
    office: "docx",
  },
  spreadsheet: {
    name: "Untitled.xlsx",
    title: "New spreadsheet",
    label: "File",
    office: "xlsx",
  },
  presentation: {
    name: "Untitled.pptx",
    title: "New presentation",
    label: "File",
    office: "pptx",
  },
} satisfies Record<
  NewItemKind,
  { name: string; title: string; label: string; office?: string }
>;

/**
 * The name and first bytes of a new file. Office files start from the
 * editor's English blank templates and always keep their extension, since
 * the name decides how a file opens.
 */
const newFileContent = async (kind: NewItemKind, name: string) => {
  const entry: { title: string; office?: string } = KINDS[kind];
  if (!entry.office) return { name, text: "" };
  const response = await reachServer(
    fetch(appPath(`/office-templates/new.${entry.office}`)),
  );
  // A missing template comes back as the app page with a 200.
  if (!response.ok || response.headers.get("content-type")?.includes("html"))
    throw new Error(`${entry.title} could not be made.`);
  return {
    name: name.toLowerCase().endsWith(`.${entry.office}`)
      ? name
      : `${name}.${entry.office}`,
    text: await response.blob(),
  };
};

/** What was made: a new file opens in the editor. */
export type NewItemResult = { kind: "folder" } | { kind: "file"; id: string };

type NewItemProps = {
  kind: NewItemKind;
  parentId: string;
  onDone: (made: NewItemResult | null) => void;
};

function useCreateItem({ kind, parentId, onDone }: NewItemProps) {
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const create = async (name: string) => {
    const trimmed = name.trim();
    if (!trimmed) return onDone(null);
    setPending(true);
    setError(null);
    try {
      if (kind === "folder") {
        await submitStorageMutationPost({
          action: "/api/files/folders",
          json: { name: trimmed, parentId },
          logicalAction: `new-folder:${parentId}:${trimmed}`,
        });
        onDone({ kind: "folder" });
      } else {
        const content = await newFileContent(kind, trimmed);
        const file = await uploadText({
          folderId: parentId,
          ...content,
          // The name's extension decides; one without, like README, still
          // opens as the kind of file chosen.
          mimeType:
            resolveUploadMimeType("", content.name) ===
            "application/octet-stream"
              ? kind === "markdown"
                ? "text/markdown"
                : "text/plain"
              : "",
          conflict: "fail",
        });
        onDone({ kind: "file", id: file.id });
      }
    } catch (caught) {
      setError(
        caught instanceof Error
          ? caught.message
          : `${KINDS[kind].label} could not be made.`,
      );
    } finally {
      setPending(false);
    }
  };
  return { create, error, pending };
}

/** Selects the name without its extension, so typing keeps ".md". */
const selectName = (
  input: HTMLInputElement | HTMLTextAreaElement,
  kind: NewItemKind,
) => {
  input.focus();
  input.setSelectionRange(
    0,
    getRenameSelectionEnd(input.value, kind === "folder" ? kind : "file"),
  );
};

/**
 * A new folder or text file named in place, at the top of the list, drawn
 * like the items around it. Enter makes it, Esc drops it; nothing exists on
 * the server before Enter.
 */
export const newItemDraft = (props: NewItemProps) => ({
  item: {
    id: "new-item",
    kind: props.kind === "folder" ? ("folder" as const) : ("file" as const),
    name: KINDS[props.kind].name,
  },
  name: <NewItemField key={props.kind} {...props} />,
});

function NewItemField(props: NewItemProps) {
  const { create, error, pending } = useCreateItem(props);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const { name: defaultName, title } = KINDS[props.kind];

  useEffect(() => {
    if (inputRef.current) selectName(inputRef.current, props.kind);
  }, [props.kind]);

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    event.stopPropagation();
    if (event.key === "Enter") void create(event.currentTarget.value);
    if (event.key === "Escape") props.onDone(null);
  };
  return (
    <>
      <NameField
        ref={inputRef}
        aria-label={`${title} name`}
        defaultValue={defaultName}
        disabled={pending}
        onBlur={(event) => {
          const value = event.currentTarget.value.trim();
          if (!value || value === defaultName) props.onDone(null);
        }}
        onKeyDown={onKeyDown}
      />
      {error ? (
        <span className="text-label text-destructive-foreground" role="alert">
          {error}
        </span>
      ) : null}
    </>
  );
}

/** On phones, typing inside a list is awkward: a small sheet instead. */
export function NewItemSheet(props: NewItemProps) {
  const { create, error, pending } = useCreateItem(props);
  const { name: defaultName, title, label } = KINDS[props.kind];
  const [name, setName] = useState(defaultName);
  return (
    <Drawer open onOpenChange={(open) => !open && props.onDone(null)}>
      <DrawerPopup showBar>
        <DrawerPanel className="grid gap-3 pb-6">
          <DrawerTitle>{title}</DrawerTitle>
          <form
            className="grid gap-3"
            onSubmit={(event) => {
              event.preventDefault();
              void create(name);
            }}
          >
            <Input
              aria-label={`${label} name`}
              autoFocus
              disabled={pending}
              value={name}
              onChange={(event) => setName(event.target.value)}
              onFocus={(event) => selectName(event.currentTarget, props.kind)}
            />
            {error ? (
              <span
                className="text-label text-destructive-foreground"
                role="alert"
              >
                {error}
              </span>
            ) : null}
            <Button disabled={pending} type="submit">
              Create
            </Button>
          </form>
        </DrawerPanel>
      </DrawerPopup>
    </Drawer>
  );
}
