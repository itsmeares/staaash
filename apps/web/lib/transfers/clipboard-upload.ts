import { randomClientId } from "@/lib/client-id";
import { isTyping } from "@/lib/is-typing";

const imageExtensions = new Map([
  ["image/png", "png"],
  ["image/jpeg", "jpg"],
  ["image/gif", "gif"],
  ["image/webp", "webp"],
  ["image/avif", "avif"],
  ["image/svg+xml", "svg"],
  ["image/bmp", "bmp"],
  ["image/tiff", "tiff"],
]);

export const shouldIgnoreClipboardPaste = (event: ClipboardEvent) =>
  event.defaultPrevented ||
  isTyping(event.target) ||
  Array.from(
    document.querySelectorAll<HTMLElement>(
      '[data-slot="dialog-popup"], [role="dialog"][aria-modal="true"], [role="alertdialog"], [role="menu"], [role="listbox"]',
    ),
  ).some((element) => element.getClientRects().length > 0);

export const nameClipboardFiles = (files: File[]) =>
  files.map((file) => {
    const isImage = file.type.startsWith("image/");
    if (file.name && !(isImage && /^image(?:\.[a-z0-9]+)?$/i.test(file.name))) {
      return file;
    }
    const extension = imageExtensions.get(file.type) ?? file.name.split(".")[1];
    const timestamp = new Date()
      .toISOString()
      .slice(0, 19)
      .replace(/[T:]/g, "-");
    const name = `Pasted ${isImage ? "image" : "file"} ${timestamp}-${randomClientId().slice(0, 8)}${extension ? `.${extension}` : ""}`;
    return new File([file], name, {
      type: file.type,
      lastModified: file.lastModified,
    });
  });

const ONE_FILE_HINT_KEY = "staaash:one-file-paste-hint";

/**
 * True once per browser, when Firefox may have left files out. It hands over
 * only the first copied file and doesn't say there were more:
 * https://bugzilla.mozilla.org/show_bug.cgi?id=864052
 */
export const shouldHintAtMissingFiles = (files: File[]) => {
  if (files.length !== 1 || !/Firefox\//.test(navigator.userAgent))
    return false;
  // A screenshot is always one file, and gets a new name.
  if (nameClipboardFiles(files)[0] !== files[0]) return false;
  if (localStorage.getItem(ONE_FILE_HINT_KEY)) return false;
  localStorage.setItem(ONE_FILE_HINT_KEY, "1");
  return true;
};
