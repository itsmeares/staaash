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
  return `Staaash runs as user ${user} and cannot write to its files folder. Give that user the folder and everything in it: sudo chown -R ${user} <your UPLOAD_LOCATION folder>`;
};
