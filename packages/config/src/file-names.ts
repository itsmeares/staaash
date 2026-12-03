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

  const [baseName, extension] = keepExtension
    ? splitExtension(originalName)
    : [originalName, ""];

  for (let attempt = 1; attempt < 10_000; attempt += 1) {
    const number = ` (${attempt})`;
    // Trim the base, not the suffix, so the renamed name still fits on disk.
    // An extension too long for that takes the number after it instead.
    const [base, suffix] =
      Buffer.byteLength(number + extension) < maxFilesystemComponentBytes
        ? [baseName, number + extension]
        : [originalName, number];
    const candidate = `${takeUtf8Bytes(
      base,
      maxFilesystemComponentBytes - Buffer.byteLength(suffix),
    )}${suffix}`;

    if (!isTaken(candidate)) {
      return candidate;
    }
  }

  throw new Error("Unable to generate a safe renamed filename.");
};
