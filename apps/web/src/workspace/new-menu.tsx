import { useLocation, useNavigate } from "@tanstack/react-router";
import {
  ChevronLeft,
  FilePlus,
  FileSpreadsheet,
  FileText,
  FolderPlus,
  FolderUp,
  Plus,
  Presentation,
  Upload,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";

import type { NewItemKind } from "@/src/workspace/files/new-item-row";
import { currentShortcutText } from "@/lib/platform";
import { Button } from "@staaash/ui/components/button";
import {
  Menu,
  MenuItem,
  MenuPopup,
  MenuSeparator,
  MenuShortcut,
  MenuTrigger,
} from "@staaash/ui/components/menu";
import {
  Popover,
  PopoverPopup,
  PopoverTrigger,
} from "@staaash/ui/components/popover";

import { useTransferContext } from "./transfer-context";

const isTyping = (target: EventTarget | null) =>
  target instanceof HTMLElement &&
  (target.tagName === "INPUT" ||
    target.tagName === "TEXTAREA" ||
    target.isContentEditable);

/**
 * The one place to create things. Works from every page: uploads go to the
 * open folder, or to the top of Files, or of Locked on Locked's pages. A
 * closed Locked asks for the PIN first, then runs the action.
 */
function useNewActions() {
  const navigate = useNavigate();
  const pathname = useLocation({ select: (location) => location.pathname });
  const { currentFilesViewFolderId } = useTransferContext();
  const inFolder = Boolean(currentFilesViewFolderId);
  const top = /^\/locked(\/|$)/.test(pathname) ? "/locked" : "/files";
  return {
    newFolder: () => {
      if (inFolder) window.dispatchEvent(new Event("staaash:new-folder"));
      else void navigate({ href: `${top}?new=folder` });
    },
    newFile: (kind: Exclude<NewItemKind, "folder">) => {
      if (inFolder)
        window.dispatchEvent(
          new CustomEvent("staaash:new-file", { detail: kind }),
        );
      else void navigate({ href: `${top}?new=${kind}` });
    },
    uploadFiles: () => {
      if (inFolder) window.dispatchEvent(new Event("staaash:upload-click"));
      else void navigate({ href: `${top}?upload=1` });
    },
    uploadFolder: () => {
      if (inFolder) {
        window.dispatchEvent(new Event("staaash:upload-folder-click"));
      } else {
        void navigate({ href: `${top}?upload=folder` });
      }
    },
  };
}

/** The sidebar's New button, or the rail's New tile. */
export function NewMenu({ rail = false }: { rail?: boolean }) {
  const actions = useNewActions();
  const newFolderRef = useRef(actions.newFolder);
  newFolderRef.current = actions.newFolder;

  // The sidebar's menu is always mounted, even when the rail shows; one
  // listener is enough.
  useEffect(() => {
    if (rail) return;
    const onKey = (e: KeyboardEvent) => {
      if (
        (e.ctrlKey || e.metaKey) &&
        e.shiftKey &&
        e.key.toLowerCase() === "n" &&
        !isTyping(e.target)
      ) {
        e.preventDefault();
        newFolderRef.current();
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [rail]);

  return (
    <Menu>
      <MenuTrigger
        render={
          rail ? (
            <Button aria-label="New" size="tile" variant="outline" />
          ) : (
            <Button size="new" variant="outline" />
          )
        }
      >
        <Plus aria-hidden className="text-primary" />
        {rail ? null : "New"}
      </MenuTrigger>
      <MenuPopup
        align="start"
        className="w-60"
        side={rail ? "right" : "bottom"}
      >
        <MenuItem onClick={actions.newFolder}>
          <FolderPlus aria-hidden />
          New folder
          <MenuShortcut>{currentShortcutText("⌘⇧N")}</MenuShortcut>
        </MenuItem>
        <MenuItem onClick={() => actions.newFile("text")}>
          <FileText aria-hidden />
          New text file
        </MenuItem>
        <MenuItem onClick={() => actions.newFile("markdown")}>
          <FileText aria-hidden />
          New Markdown file
        </MenuItem>
        <MenuSeparator />
        <MenuItem onClick={() => actions.newFile("document")}>
          <FileText aria-hidden className="text-info-foreground" />
          New document
        </MenuItem>
        <MenuItem onClick={() => actions.newFile("spreadsheet")}>
          <FileSpreadsheet aria-hidden className="text-success-foreground" />
          New spreadsheet
        </MenuItem>
        <MenuItem onClick={() => actions.newFile("presentation")}>
          <Presentation aria-hidden className="text-warning-foreground" />
          New presentation
        </MenuItem>
        <MenuSeparator />
        <MenuItem onClick={actions.uploadFiles}>
          <Upload aria-hidden />
          Upload files
        </MenuItem>
        <MenuItem onClick={actions.uploadFolder}>
          <FolderUp aria-hidden />
          Upload folder
        </MenuItem>
      </MenuPopup>
    </Menu>
  );
}

const tileClass =
  "grid cursor-pointer justify-items-center gap-2 rounded-2xl bg-hover px-1 py-4 text-meta outline-none focus-visible:ring-2 focus-visible:ring-ring active:bg-pressed [&_svg]:size-6 [&_svg]:text-primary";

/**
 * The phone bar's +: big tiles just above the bar. New file shows the kinds
 * of file in their place.
 */
export function NewTiles({ className }: { className?: string }) {
  const actions = useNewActions();
  const [open, setOpen] = useState(false);
  const [choosingFile, setChoosingFile] = useState(false);
  const run = (action: () => void) => () => {
    setOpen(false);
    setChoosingFile(false);
    action();
  };
  const tiles = choosingFile
    ? [
        {
          label: "Text file",
          icon: FileText,
          run: run(() => actions.newFile("text")),
        },
        {
          label: "Markdown file",
          icon: FileText,
          run: run(() => actions.newFile("markdown")),
        },
        {
          label: "Document",
          icon: FileText,
          run: run(() => actions.newFile("document")),
        },
        {
          label: "Spreadsheet",
          icon: FileSpreadsheet,
          run: run(() => actions.newFile("spreadsheet")),
        },
        {
          label: "Presentation",
          icon: Presentation,
          run: run(() => actions.newFile("presentation")),
        },
      ]
    : [
        { label: "New folder", icon: FolderPlus, run: run(actions.newFolder) },
        { label: "New file", icon: FilePlus, run: () => setChoosingFile(true) },
        { label: "Upload files", icon: Upload, run: run(actions.uploadFiles) },
        {
          label: "Upload folder",
          icon: FolderUp,
          run: run(actions.uploadFolder),
        },
      ];

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) setChoosingFile(false);
      }}
    >
      <PopoverTrigger
        render={
          <Button
            aria-label={open ? "Close" : "New"}
            className={className}
            size="fab"
          />
        }
      >
        <Plus aria-hidden strokeWidth={2.1} />
      </PopoverTrigger>
      <PopoverPopup aria-label="New" sheet side="top" sideOffset={12}>
        {choosingFile ? (
          <Button
            className="mb-2"
            size="sm"
            variant="ghost-muted"
            onClick={() => setChoosingFile(false)}
          >
            <ChevronLeft aria-hidden />
            New file
          </Button>
        ) : null}
        <div className="grid grid-cols-2 gap-2.5">
          {tiles.map(({ label, icon: Icon, run: onClick }) => (
            <button
              className={tileClass}
              key={label}
              type="button"
              onClick={onClick}
            >
              <Icon aria-hidden />
              {label}
            </button>
          ))}
        </div>
      </PopoverPopup>
    </Popover>
  );
}
