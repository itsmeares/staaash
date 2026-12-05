import { FileText, Folder } from "lucide-react";
import { useEffect, useRef, useState, type KeyboardEvent } from "react";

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

export type NewItemKind = "folder" | "text" | "markdown";

/** A kind from a link or an event, or null when it names none. */
export const asNewItemKind = (value: unknown): NewItemKind | null =>
  value === "folder" || value === "text" || value === "markdown" ? value : null;

const KINDS = {
  folder: { name: "Untitled folder", title: "New folder", label: "Folder" },
  text: { name: "Untitled.txt", title: "New text file", label: "File" },
  markdown: {
    name: "Untitled.md",
    title: "New Markdown file",
    label: "File",
  },
} satisfies Record<NewItemKind, { name: string; title: string; label: string }>;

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
        const file = await uploadText({
          folderId: parentId,
          name: trimmed,
          text: "",
          // The name's extension decides; one without, like README, still
          // opens as the kind of file chosen.
          mimeType:
            resolveUploadMimeType("", trimmed) === "application/octet-stream"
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
const selectName = (input: HTMLInputElement, kind: NewItemKind) => {
  const dot = input.value.lastIndexOf(".");
  input.focus();
  if (kind === "folder" || dot <= 0) input.select();
  else input.setSelectionRange(0, dot);
};

/**
 * A new folder or text file named in place, at the top of the list. Enter
 * makes it, Esc drops it; nothing exists on the server before Enter.
 */
export function NewItemRow({
  view,
  ...props
}: NewItemProps & { view: "list" | "grid" }) {
  const { create, error, pending } = useCreateItem(props);
  const inputRef = useRef<HTMLInputElement>(null);
  const { name: defaultName, title } = KINDS[props.kind];
  const Icon = props.kind === "folder" ? Folder : FileText;

  useEffect(() => {
    if (inputRef.current) selectName(inputRef.current, props.kind);
  }, [props.kind]);

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    event.stopPropagation();
    if (event.key === "Enter") void create(event.currentTarget.value);
    if (event.key === "Escape") props.onDone(null);
  };
  const field = (
    <span className="grid min-w-0 flex-1 gap-1">
      <Input
        ref={inputRef}
        aria-label={`${title} name`}
        defaultValue={defaultName}
        disabled={pending}
        key={props.kind}
        size="sm"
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
    </span>
  );

  if (view === "grid") {
    return (
      <div className="grid min-w-0 grid-cols-1 gap-1.5 rounded-xl border border-primary/45 bg-primary/9 p-1.5">
        <div className="grid aspect-4/3 place-items-center rounded-lg bg-hover text-muted-foreground">
          <Icon aria-hidden className="size-10" strokeWidth={1.4} />
        </div>
        {field}
      </div>
    );
  }
  return (
    <div className="flex min-h-11 items-center gap-2.5 rounded-lg bg-selected px-1.5 py-1">
      <Icon aria-hidden className="size-5 shrink-0 text-muted-foreground" />
      {field}
    </div>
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
