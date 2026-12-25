import {
  ClipboardCopy,
  Copy,
  Download,
  ExternalLink,
  Files,
  FilePen,
  FolderInput,
  Heart,
  HeartOff,
  Info,
  Link2,
  LockKeyhole,
  LockKeyholeOpen,
  MonitorUp,
  Palette,
  PencilLine,
  Pin,
  PinOff,
  RotateCcw,
  Scissors,
  Trash2,
} from "lucide-react";

import type { DashboardContextMenuGroup } from "@/src/dashboard-context-menu";
import { FOLDER_SWATCHES, folderColorStyle } from "@/lib/folder-color";
import { COPY_FAILED, copyText } from "@/lib/clipboard";
import { plural } from "@/lib/plural";
import { toast } from "@staaash/ui/components/toast";

type ItemActionHandlers = {
  open?: () => void;
  /** Text files the editor can open. */
  edit?: () => void;
  /** Opens the file in Staaash Desktop, which saves changes back. */
  openOnComputer?: () => void;
  /** "Open" by default; "Download" for files with no viewer. */
  openLabel?: string;
  share?: { manage: boolean; run: () => void };
  download?: () => void;
  rename?: () => void;
  /** Folders only: a color from the swatches, or null for the default. */
  color?: { current: string | null; run: (color: string | null) => void };
  cut?: () => void;
  copy?: () => void;
  /** Opens the move picker. */
  move?: () => void;
  /** Opens the same picker to copy. */
  copyTo?: () => void;
  /** Moves into Locked, after a confirm. */
  lock?: () => void;
  /** Inside Locked: picks a folder in Files to move back to. */
  moveOut?: () => void;
  favorite?: { isFavorite: boolean; run: () => void };
  pin?: { pinned: boolean; run: () => void };
  details?: () => void;
  trash?: () => void;
  restore?: () => void;
  deleteForever?: () => void;
};

/** What still makes sense for a file whose content is missing. */
const withoutContent = ({
  share,
  favorite,
  pin,
  details,
  trash,
  restore,
  deleteForever,
}: ItemActionHandlers): ItemActionHandlers => ({
  share: share?.manage ? share : undefined,
  favorite,
  pin,
  details,
  trash,
  restore,
  deleteForever,
});

/**
 * The one menu for a file or folder. Pages pass the handlers they support;
 * anything missing is left out. `count` is how many items the action
 * covers when the clicked item is part of a selection.
 */
// Each handler a page may pass adds or leaves out one menu entry.
// fallow-ignore-next-line complexity
export function buildItemActions({
  name,
  kind,
  count = 1,
  contentMissing = false,
  ...offered
}: ItemActionHandlers & {
  name: string;
  kind: "file" | "folder";
  count?: number;
  contentMissing?: boolean;
}): DashboardContextMenuGroup[] {
  const bulk = count > 1;
  const handlers = contentMissing && !bulk ? withoutContent(offered) : offered;
  const icon = "size-4";
  return [
    {
      actions: [
        {
          hidden: !handlers.open || bulk,
          icon: <ExternalLink className={icon} />,
          label: handlers.openLabel ?? "Open",
          shortcut: "↵",
          onSelect: handlers.open,
        },
        {
          hidden: !handlers.edit || bulk,
          icon: <FilePen className={icon} />,
          label: "Edit",
          onSelect: handlers.edit,
        },
        {
          hidden: !handlers.openOnComputer || bulk,
          icon: <MonitorUp className={icon} />,
          label: "Open on this computer",
          onSelect: handlers.openOnComputer,
        },
        {
          hidden: !handlers.share || bulk,
          icon: <Link2 className={icon} />,
          label: handlers.share?.manage ? "Manage links" : "Share",
          quick: "Share",
          onSelect: handlers.share?.run,
        },
        {
          hidden: !handlers.download,
          icon: <Download className={icon} />,
          label: bulk
            ? `Download ${plural(count, "item")} as zip`
            : kind === "folder"
              ? "Download as zip"
              : "Download",
          quick: "Download",
          onSelect: handlers.download,
        },
      ],
    },
    {
      actions: [
        {
          hidden: !handlers.rename,
          disabled: bulk,
          icon: <PencilLine className={icon} />,
          label: "Rename",
          shortcut: "F2",
          onSelect: handlers.rename,
        },
        {
          hidden: !handlers.color || bulk,
          icon: <Palette className={icon} />,
          label: "Color",
          subActions: FOLDER_SWATCHES.map((swatch) => ({
            icon: (
              <span
                aria-hidden
                className="size-3.5 rounded-full"
                style={{ background: folderColorStyle(swatch.name)?.color }}
              />
            ),
            label: swatch.label,
            shortcut:
              (handlers.color?.current ?? "stone") === swatch.name
                ? "✓"
                : undefined,
            onSelect: () =>
              handlers.color?.run(swatch.name === "stone" ? null : swatch.name),
          })),
        },
        {
          hidden: !handlers.cut,
          icon: <Scissors className={icon} />,
          label: bulk ? `Cut ${plural(count, "item")}` : "Cut",
          shortcut: "⌘X",
          onSelect: handlers.cut,
        },
        {
          hidden: !handlers.copy,
          icon: <Copy className={icon} />,
          label: bulk ? `Copy ${plural(count, "item")}` : "Copy",
          shortcut: "⌘C",
          onSelect: handlers.copy,
        },
        {
          hidden: !handlers.move,
          icon: <FolderInput className={icon} />,
          label: bulk ? `Move ${plural(count, "item")}…` : "Move…",
          quick: "Move",
          onSelect: handlers.move,
        },
        {
          hidden: !handlers.copyTo,
          icon: <Files className={icon} />,
          label: bulk ? `Copy ${plural(count, "item")} to…` : "Copy to…",
          onSelect: handlers.copyTo,
        },
        {
          hidden: !handlers.lock,
          icon: <LockKeyhole className={icon} />,
          label: bulk
            ? `Move ${plural(count, "item")} to Locked`
            : "Move to Locked",
          onSelect: handlers.lock,
        },
        {
          hidden: !handlers.moveOut,
          icon: <LockKeyholeOpen className={icon} />,
          label: bulk
            ? `Move ${plural(count, "item")} out of Locked…`
            : "Move out of Locked…",
          onSelect: handlers.moveOut,
        },
        {
          hidden: !handlers.favorite || bulk,
          icon: handlers.favorite?.isFavorite ? (
            <HeartOff className={icon} />
          ) : (
            <Heart className={icon} />
          ),
          label: handlers.favorite?.isFavorite
            ? "Remove from favorites"
            : "Add to favorites",
          onSelect: handlers.favorite?.run,
        },
        {
          hidden: !handlers.pin || bulk,
          icon: handlers.pin?.pinned ? (
            <PinOff className={icon} />
          ) : (
            <Pin className={icon} />
          ),
          label: handlers.pin?.pinned ? "Unpin" : "Pin",
          onSelect: handlers.pin?.run,
        },
        {
          hidden: !handlers.details || bulk,
          icon: <Info className={icon} />,
          label: "Details",
          shortcut: "I",
          onSelect: handlers.details,
        },
        {
          hidden: bulk,
          icon: <ClipboardCopy className={icon} />,
          label: "Copy name",
          onSelect: () =>
            void copyText(name).catch(() => toast.error(COPY_FAILED)),
        },
      ],
    },
    {
      actions: [
        {
          hidden: !handlers.restore,
          icon: <RotateCcw className={icon} />,
          label: bulk ? `Restore ${plural(count, "item")}` : "Restore",
          quick: "Restore",
          onSelect: handlers.restore,
        },
        {
          destructive: true,
          hidden: !handlers.trash,
          icon: <Trash2 className={icon} />,
          label: bulk
            ? `Move ${plural(count, "item")} to trash`
            : "Move to trash",
          quick: "Trash",
          shortcut: "⌫",
          onSelect: handlers.trash,
        },
        {
          destructive: true,
          hidden: !handlers.deleteForever,
          icon: <Trash2 className={icon} />,
          label: "Delete forever",
          quick: "Delete",
          onSelect: handlers.deleteForever,
        },
      ],
    },
  ];
}
