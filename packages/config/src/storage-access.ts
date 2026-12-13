/**
 * Plain words for a files folder that Staaash's user may not write, such as
 * after Docker's `user:` setting is turned on over files root still owns.
 * Root can write anywhere, so its refusals have another cause and keep their
 * own message.
 */
export const describeStorageAccessError = (error: unknown) => {
  const uid = process.getuid?.();
  if ((error as { code?: unknown } | null)?.code !== "EACCES" || !uid) {
    return null;
  }
  const user = `${uid}:${process.getgid?.() ?? uid}`;
  return `${(error as Error).message}. Staaash runs as user ${user}. If another user owns the files folder, give it to this one: sudo chown -R ${user} <your UPLOAD_LOCATION folder>`;
};

// Saves and replacements keep the old content as a version, which counts too.
export const STORAGE_FULL_MESSAGE =
  "Your storage is full. A save keeps the old version too, so it needs room for both. Empty trash or delete older versions in Settings, or ask the owner for more space.";
