import {
  Archive,
  Box,
  File,
  FileSpreadsheet,
  FileText,
  Folder,
  Image,
  Music,
  Presentation,
  Video,
  type LucideIcon,
} from "lucide-react";
import type { CSSProperties } from "react";

import type { ItemVisual, ItemVisualKind } from "./item-visuals";

const itemVisualIconMap: Record<ItemVisualKind, LucideIcon> = {
  archive: Archive,
  audio: Music,
  document: FileText,
  file: File,
  folder: Folder,
  image: Image,
  model: Box,
  pdf: FileText,
  presentation: Presentation,
  spreadsheet: FileSpreadsheet,
  text: FileText,
  video: Video,
};

export function ItemTypeIcon({
  className = "inline-flex size-6.5 shrink-0 items-center justify-center rounded-sm lg:size-7.5",
  icon,
  size = 14,
  tone = "filled",
  color,
  visual,
}: {
  className?: string;
  icon?: LucideIcon;
  size?: number;
  tone?: "filled" | "plain";
  /** Overrides the type color, for colored folders. */
  color?: string;
  visual: ItemVisual;
}) {
  const Icon = icon ?? itemVisualIconMap[visual.kind];
  const filled = tone === "filled";
  const style: CSSProperties = {
    color: color ?? visual.color,
    ...(filled ? { background: visual.background } : {}),
  };

  return (
    <span
      aria-label={visual.label}
      className={className}
      role="img"
      style={style}
      title={visual.label}
    >
      <Icon size={size} strokeWidth={1.8} color="currentColor" aria-hidden />
    </span>
  );
}
