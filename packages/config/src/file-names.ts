/** Locked's top folder in each Files root, on disk and in metadata. */
export const LOCKED_FOLDER_NAME = ".staaash-locked";

const lockedPath = String.raw`\.staaash-locked(?:/|\b)`;

/**
 * Text an owner reads, such as an error, with every path inside Locked
 * replaced. Node quotes paths, and a quoted name may have spaces.
 */
export const hideLockedPaths = (text: string) =>
  text
    .replace(
      new RegExp(`(['"])[^'"]*${lockedPath}[^'"]*\\1`, "g"),
      "$1Locked item$1",
    )
    .replace(new RegExp(`\\S*${lockedPath}\\S*`, "g"), "Locked item");

/** The longest file or folder name a disk accepts, in bytes. */
export const maxFilesystemComponentBytes = 255;

// Linux PATH_MAX is 4096 bytes including the terminating NUL.
export const maxFilesystemPathBytes = 4095;

/** Characters Windows refuses in a name. Linux and macOS disks keep them. */
export const WINDOWS_NAME_CHARACTERS = /[\\<>:"|?*]/;

const windowsDeviceNames = new Set([
  "CON",
  "PRN",
  "AUX",
  "NUL",
  ...["COM", "LPT"].flatMap((port) =>
    Array.from({ length: 9 }, (_, index) => `${port}${index + 1}`),
  ),
]);

/**
 * Why `name` can't be a stored file or folder name, or null. A server whose
 * disk holds only Windows names, such as an exFAT drive or the Windows
 * server, also refuses Windows' characters, a trailing dot or space, and
 * device names with any extension, such as `aux.js`.
 */
export const findNameProblem = (name: string, windowsNamesOnly: boolean) => {
  if (name.length === 0) return "required";
  if (
    name.includes("/") ||
    // Storage keys use "/" on every system, so the journal refuses "\\" too.
    name.includes("\\") ||
    name.includes("\u0000") ||
    (windowsNamesOnly && WINDOWS_NAME_CHARACTERS.test(name))
  ) {
    return "invalidCharacter";
  }
  if (Buffer.byteLength(name) > maxFilesystemComponentBytes) return "tooLong";
  if (windowsNamesOnly && /[ .]$/.test(name)) return "trailingSpaceOrDot";
  if (name === "." || name === "..") return "reserved";
  if (
    windowsNamesOnly &&
    windowsDeviceNames.has(name.replace(/\..*/s, "").toUpperCase())
  ) {
    return "reserved";
  }
  // Locked's folder on disk; a second one would hide or block it.
  if (name.toLowerCase() === LOCKED_FOLDER_NAME) return "reserved";
  return null;
};

export const takeUtf8Bytes = (value: string, maxBytes: number) => {
  let result = "";
  let usedBytes = 0;
  for (const character of value) {
    const characterBytes = Buffer.byteLength(character);
    if (usedBytes + characterBytes > maxBytes) break;
    result += character;
    usedBytes += characterBytes;
  }
  return result;
};

const splitExtension = (name: string) => {
  const dot = name.lastIndexOf(".");
  return dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ""];
};

/**
 * `name` with `suffix` before its extension. The name is trimmed, not the
 * suffix, so the result still fits on disk. An extension too long for that
 * takes the suffix after it instead.
 */
const addSuffix = (name: string, suffix: string, keepExtension = true) => {
  const [stem, extension] = keepExtension ? splitExtension(name) : [name, ""];
  const room =
    maxFilesystemComponentBytes - Buffer.byteLength(suffix + extension);
  // Any one character fits in four bytes, so the stem never ends up empty.
  return room >= Math.min(4, Buffer.byteLength(stem))
    ? `${takeUtf8Bytes(stem, room)}${suffix}${extension}`
    : `${takeUtf8Bytes(name, maxFilesystemComponentBytes - Buffer.byteLength(suffix))}${suffix}`;
};

const pad = (value: number) => String(value).padStart(2, "0");

/**
 * `report (conflict, Laptop, 2026-10-22 10-15).docx`, with " 2", " 3" and so
 * on after the time when that name is taken. Sync clients keep their side of
 * a conflict under this name. A long `report` is cut short to fit.
 */
export const buildConflictCopyName = (
  name: string,
  deviceName: string,
  now: Date,
  attempt = 1,
) => {
  const stamp = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}-${pad(now.getMinutes())}`;
  // Shortened too, or a long one leaves no room for the file's own name.
  const device =
    takeUtf8Bytes(deviceName.replace(/[<>:"/\\|?*()]/g, "").trim(), 80) ||
    "this device";
  const number = attempt === 1 ? "" : ` ${attempt}`;
  // One Unicode form, so the server cuts the name at the same letter.
  return addSuffix(
    name.normalize("NFC"),
    ` (conflict, ${device}, ${stamp}${number})`.normalize("NFC"),
  );
};

/**
 * Whether `copyName` is a name `buildConflictCopyName` gives `originalName`.
 * A sync client may hold either name in another Unicode form or case.
 */
export const isConflictCopyName = (copyName: string, originalName: string) => {
  const key = (name: string) => name.normalize("NFC").toLowerCase();
  const original = originalName.normalize("NFC");
  // Compared as whole names: lowercase depends on the letters around, as in
  // Greek, where a capital sigma has two forms.
  const tags = copyName.normalize("NFC").matchAll(/ \(conflict, [^()]*\)/gi);
  return [...tags].some(
    ([tag]) => key(addSuffix(original, tag)) === key(copyName),
  );
};

/**
 * The name, or "name (1).ext", "name (2).ext" and so on when it is taken.
 * Folders keep the number at the end of the whole name.
 */
export const buildSafeRenamedFileName = (
  originalName: string,
  existingNames: Iterable<string>,
  { keepExtension = true }: { keepExtension?: boolean } = {},
) => {
  // Skip case variants too, so the new name also fits on disks that ignore case.
  const takenNames = new Set(
    Array.from(existingNames, (name) => name.toLowerCase()),
  );
  const isTaken = (name: string) => takenNames.has(name.toLowerCase());

  if (!isTaken(originalName)) {
    return originalName;
  }

  for (let attempt = 1; attempt < 10_000; attempt += 1) {
    const candidate = addSuffix(originalName, ` (${attempt})`, keepExtension);
    if (!isTaken(candidate)) {
      return candidate;
    }
  }

  throw new Error("Unable to generate a safe renamed filename.");
};
