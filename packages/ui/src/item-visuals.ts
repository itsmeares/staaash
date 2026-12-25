import {
  normalizeMimeType,
  resolveViewerKind,
} from "@staaash/config/media-types";

export type ItemVisualKind =
  | "archive"
  | "audio"
  | "document"
  | "file"
  | "folder"
  | "image"
  | "model"
  | "pdf"
  | "presentation"
  | "spreadsheet"
  | "text"
  | "video";

export type ItemVisual = {
  kind: ItemVisualKind;
  label: string;
  color: string;
  background: string;
};

const tinted = (kind: ItemVisualKind, label: string, token: string) => ({
  kind,
  label,
  color: `var(${token})`,
  background: `color-mix(in oklab, var(${token}) 12%, transparent)`,
});

const fileVisuals: Record<Exclude<ItemVisualKind, "folder">, ItemVisual> = {
  archive: tinted("archive", "Archive", "--file-doc"),
  audio: tinted("audio", "Audio", "--file-audio"),
  document: tinted("document", "Document", "--info"),
  file: tinted("file", "File", "--file-doc"),
  image: tinted("image", "Image", "--file-image"),
  model: tinted("model", "3D model", "--file-model"),
  pdf: tinted("pdf", "PDF", "--file-pdf"),
  presentation: tinted("presentation", "Presentation", "--warning"),
  spreadsheet: tinted("spreadsheet", "Spreadsheet", "--success"),
  text: tinted("text", "Text", "--file-doc"),
  video: tinted("video", "Video", "--file-video"),
};

// One branch per file type.
// fallow-ignore-next-line complexity
export function getItemVisual(
  kind: "file" | "folder",
  mimeType?: string | null,
  fileName?: string,
): ItemVisual {
  if (kind === "folder") {
    return {
      kind: "folder",
      label: "Folder",
      color: "var(--muted-foreground)",
      background: "color-mix(in oklab, var(--foreground) 6%, transparent)",
    };
  }

  const mime = normalizeMimeType(mimeType ?? "");

  const viewerKind = resolveViewerKind(mime, fileName);
  if (viewerKind === "image") return fileVisuals.image;
  if (viewerKind === "model") return fileVisuals.model;
  if (viewerKind === "office") {
    const name = fileName?.toLowerCase() ?? "";
    if (/[.](xlsx|xls|ods)$/.test(name)) return fileVisuals.spreadsheet;
    if (/[.](pptx|ppt|odp)$/.test(name)) return fileVisuals.presentation;
    return fileVisuals.document;
  }
  if (mime.startsWith("video/")) return fileVisuals.video;
  if (mime.startsWith("audio/")) return fileVisuals.audio;
  if (mime.includes("pdf")) return fileVisuals.pdf;
  // Tables in plain text: they open in the text editor but read as a sheet.
  if (
    mime === "text/csv" ||
    mime === "text/tab-separated-values" ||
    /[.](csv|tsv)$/i.test(fileName ?? "")
  )
    return fileVisuals.spreadsheet;
  if (
    viewerKind === "text" ||
    mime.startsWith("text/") ||
    mime.includes("typescript") ||
    mime.includes("json") ||
    mime.includes("document")
  )
    return fileVisuals.text;
  if (mime.includes("zip") || mime.includes("archive") || mime.includes("tar"))
    return fileVisuals.archive;

  return fileVisuals.file;
}
