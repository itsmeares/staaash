export type ViewerKind =
  | "image"
  | "video"
  | "audio"
  | "pdf"
  | "text"
  | "model"
  | "office";

export const VIEWER_MIME_PREFIXES: Array<[prefix: string, kind: ViewerKind]> = [
  ["image/", "image"],
  ["video/", "video"],
  ["audio/", "audio"],
  ["application/pdf", "pdf"],
  ["text/", "text"],
];

const HEIC_EXTENSION_MIME_TYPES = new Map([
  ["heic", "image/heic"],
  ["heif", "image/heif"],
]);
export const HEIC_NAME_PATTERN = `[.](${[...HEIC_EXTENSION_MIME_TYPES.keys()].join("|")})$`;
const heicNamePattern = new RegExp(HEIC_NAME_PATTERN, "i");
const heicMimeTypes = new Set([
  ...HEIC_EXTENSION_MIME_TYPES.values(),
  "image/heic-sequence",
  "image/heif-sequence",
]);

const TIFF_EXTENSIONS = ["tif", "tiff"];
export const TIFF_NAME_PATTERN = `[.](${TIFF_EXTENSIONS.join("|")})$`;
const tiffNamePattern = new RegExp(TIFF_NAME_PATTERN, "i");

/** Camera RAW files. Browsers cannot draw them, so they show a JPEG preview. */
const RAW_EXTENSIONS = [
  "3fr",
  "arw",
  "cr2",
  "cr3",
  "crw",
  "dcr",
  "dng",
  "erf",
  "fff",
  "iiq",
  "k25",
  "kdc",
  "mef",
  "mos",
  "mrw",
  "nef",
  "nrw",
  "orf",
  "ori",
  "pef",
  "raf",
  "raw",
  "rw2",
  "rwl",
  "sr2",
  "srf",
  "srw",
  "x3f",
];
export const RAW_NAME_PATTERN = `[.](${RAW_EXTENSIONS.join("|")})$`;
const rawNamePattern = new RegExp(RAW_NAME_PATTERN, "i");

/** Pictures every browser draws itself. */
const BROWSER_IMAGE_TYPES = new Set([
  "image/avif",
  "image/bmp",
  "image/gif",
  "image/jpeg",
  "image/png",
  "image/svg+xml",
  "image/webp",
]);

export const normalizeMimeType = (mimeType: string) =>
  mimeType.split(";")[0]?.trim().toLowerCase() ?? "";

const hasViewerMimeType = (mime: string) =>
  VIEWER_MIME_PREFIXES.some(([prefix]) => mime.startsWith(prefix));

const isHeicFile = (mime: string, name: string) =>
  heicMimeTypes.has(mime) ||
  (!hasViewerMimeType(mime) && heicNamePattern.test(name));

const isTiffFile = (mime: string, name: string) =>
  mime === "image/tiff" ||
  (!hasViewerMimeType(mime) && tiffNamePattern.test(name));

// Systems name RAW types differently (image/x-nikon-nef, image/tiff for DNG),
// so any non-browser image type with a RAW name counts.
const isRawFile = (mime: string, name: string) =>
  rawNamePattern.test(name) &&
  (!hasViewerMimeType(mime) ||
    (mime.startsWith("image/") && !BROWSER_IMAGE_TYPES.has(mime)));

export type PhotoPreviewSource = "raw" | "heic" | "tiff";

/**
 * Photos the browser cannot draw. The worker saves a JPEG of each, which the
 * viewer shows; downloads stay the original. A declared browser type wins
 * over the name, so a JPEG named .heic is never decoded as one.
 */
export const photoPreviewSource = (file: {
  mimeType: string;
  name: string;
}): PhotoPreviewSource | null => {
  const mime = normalizeMimeType(file.mimeType);
  if (isRawFile(mime, file.name)) return "raw";
  if (isHeicFile(mime, file.name)) return "heic";
  if (isTiffFile(mime, file.name)) return "tiff";
  return null;
};

export const needsPhotoPreview = (file: { mimeType: string; name: string }) =>
  photoPreviewSource(file) !== null;

/**
 * Types the viewer can show, for uploads that name none, like the desktop app.
 * Active content (HTML, SVG, scripts) stays out, so a guess never makes a file
 * render differently than its uploader asked.
 */
const EXTENSION_MIME_TYPES = new Map([
  ...HEIC_EXTENSION_MIME_TYPES,
  ["avif", "image/avif"],
  ["bmp", "image/bmp"],
  ["gif", "image/gif"],
  ["jpeg", "image/jpeg"],
  ["jpg", "image/jpeg"],
  ["png", "image/png"],
  ["tif", "image/tiff"],
  ["tiff", "image/tiff"],
  ["webp", "image/webp"],
  ["avi", "video/x-msvideo"],
  ["m4v", "video/mp4"],
  ["mkv", "video/x-matroska"],
  ["mov", "video/quicktime"],
  ["mp4", "video/mp4"],
  ["ogv", "video/ogg"],
  ["webm", "video/webm"],
  ["aac", "audio/aac"],
  ["flac", "audio/flac"],
  ["m4a", "audio/mp4"],
  ["mp3", "audio/mpeg"],
  ["oga", "audio/ogg"],
  ["ogg", "audio/ogg"],
  ["opus", "audio/ogg"],
  ["wav", "audio/wav"],
  ["pdf", "application/pdf"],
  ["stl", "model/stl"],
  ["3mf", "model/3mf"],
  ["obj", "model/obj"],
  ["glb", "model/gltf-binary"],
  [
    "docx",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ],
  ["xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"],
  [
    "pptx",
    "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ],
  ["odt", "application/vnd.oasis.opendocument.text"],
  ["ods", "application/vnd.oasis.opendocument.spreadsheet"],
  ["odp", "application/vnd.oasis.opendocument.presentation"],
  ["doc", "application/msword"],
  ["xls", "application/vnd.ms-excel"],
  ["ppt", "application/vnd.ms-powerpoint"],
  ["csv", "text/csv"],
  ["tsv", "text/tab-separated-values"],
  ["gcode", "text/x-gcode"],
  ["log", "text/plain"],
  ["md", "text/markdown"],
  ["txt", "text/plain"],
]);

export const resolveUploadMimeType = (mimeType: string, fileName: string) => {
  const normalized = normalizeMimeType(mimeType);
  if (normalized && normalized !== "application/octet-stream") return mimeType;
  const dot = fileName.lastIndexOf(".");
  const extension = dot < 0 ? "" : fileName.slice(dot + 1).toLowerCase();
  return (
    EXTENSION_MIME_TYPES.get(extension) ??
    (normalized ? mimeType : "application/octet-stream")
  );
};

// Strings, so the list queries in SQL match files the same way.
export const MODEL_NAME_PATTERN = "[.](stl|3mf|obj|glb)$";
export const GCODE_NAME_PATTERN = "[.]gcode$";
const modelNamePattern = new RegExp(MODEL_NAME_PATTERN, "i");
const gcodeNamePattern = new RegExp(GCODE_NAME_PATTERN, "i");
// Plain-text files that browsers label application/* or send with no type.
// Known by name, so files uploaded before this list open too.
export const TEXT_NAME_PATTERN =
  "[.](cfg|conf|csv|env|ini|json|log|md|properties|toml|tsv|txt|xml|yaml|yml)$";
const textNamePattern = new RegExp(TEXT_NAME_PATTERN, "i");

/** G-code opens on the picture the slicer saved in it, which is also its card picture. */
export const isGcodeFile = (fileName: string) =>
  gcodeNamePattern.test(fileName);

export const OFFICE_NAME_PATTERN =
  "[.](docx|xlsx|pptx|odt|ods|odp|doc|xls|ppt)$";
const officeNamePattern = new RegExp(OFFICE_NAME_PATTERN, "i");
/** Word, Excel and PowerPoint files and their OpenDocument and old forms. */
export const isOfficeFile = (fileName: string) =>
  officeNamePattern.test(fileName);

export const resolveViewerKind = (
  mimeType: string,
  fileName?: string,
): ViewerKind | null => {
  // Browsers name 3D files in many ways (Windows calls STL a certificate), so
  // the name decides. The viewer parses the bytes itself and never hands them
  // to the browser to render.
  if (fileName && modelNamePattern.test(fileName)) return "model";
  // Older uploads stored G-code without a type.
  if (fileName && isGcodeFile(fileName)) return "text";
  const normalized = normalizeMimeType(mimeType);
  // Office files often arrive as a generic or zip type. A photo, video, sound
  // or PDF with an office name still opens as what it is.
  if (
    fileName &&
    isOfficeFile(fileName) &&
    !/^(image|video|audio)\/|^application\/pdf/.test(normalized)
  )
    return "office";

  for (const [prefix, kind] of VIEWER_MIME_PREFIXES) {
    if (normalized === prefix || normalized.startsWith(prefix)) {
      return kind;
    }
  }

  if (fileName && textNamePattern.test(fileName)) return "text";
  if (fileName && photoPreviewSource({ mimeType: normalized, name: fileName }))
    return "image";

  return null;
};

/**
 * Files that get a small thumbnail: photos (RAW, HEIC and TIFF too) and video frames.
 * SVG is left out because it can carry scripts and FFmpeg cannot draw it.
 */
export const canHaveThumbnail = (mimeType: string, fileName?: string) => {
  const kind = resolveViewerKind(mimeType, fileName);
  return (
    // Audio counts for its embedded album art; files without one settle as
    // failed once and keep their icon.
    ((kind === "image" || kind === "video" || kind === "audio") &&
      !normalizeMimeType(mimeType).startsWith("image/svg")) ||
    kind === "model" ||
    isGcodeFile(fileName ?? "")
  );
};
