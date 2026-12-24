// A resumable upload leaves its session in localStorage, so picking the same
// file again after a reload carries on from where it stopped.

import { appPath } from "@/lib/app-path";

const PREFIX = "staaash:upload-session:";

// Browsers let a hidden tab's timers run only once a minute.
const ALIVE_MS = 75_000;

export type StoredUploadSession = {
  sessionId: string;
  expectedChecksum?: string;
  fileName?: string;
  fileSize?: number;
  lastModified?: number;
  /** When a tab that still sends this file last said so. */
  aliveAt?: number;
};

export type UnfinishedUpload = { name: string; storageKey: string };

export const sessionStorageKeys = (
  folderId: string,
  file: File,
  choice = "",
) => {
  const legacy = `${PREFIX}${folderId}:${file.name}:${file.size}`;
  return { legacy, current: `${legacy}:${file.lastModified}${choice}` };
};

/** This browser started a resumable upload of the file, into any folder. */
export const hasSession = (file: File) =>
  Object.keys(localStorage).some(
    (key) =>
      key.startsWith(PREFIX) &&
      `${key}:`.includes(`:${file.name}:${file.size}:`),
  );

const read = (storageKey: string): Partial<StoredUploadSession> | null => {
  try {
    return JSON.parse(localStorage.getItem(storageKey) ?? "null");
  } catch {
    return null;
  }
};

// Newer sessions keep the name in the stored value, older ones in the key.
const nameOf = (
  storageKey: string,
  stored: Partial<StoredUploadSession> | null,
) => {
  if (typeof stored?.fileName === "string") return stored.fileName;
  const rest = storageKey.slice(PREFIX.length);
  return rest.slice(rest.indexOf(":") + 1, rest.lastIndexOf(":"));
};

/** Forgets an upload for good, so the server lets go of its space too. */
export const dropSession = (storageKey: string) => {
  const sessionId = read(storageKey)?.sessionId;
  localStorage.removeItem(storageKey);
  if (!sessionId) return;
  void fetch(appPath(`/api/uploads/sessions/${sessionId}`), {
    method: "DELETE",
  }).catch(() => undefined);
};

/** Uploads no tab is sending any more, in any folder. */
export const readUnfinishedUploads = (now = Date.now()): UnfinishedUpload[] =>
  Array.from({ length: localStorage.length }, (_, index) =>
    localStorage.key(index),
  )
    .filter((key): key is string => Boolean(key?.startsWith(PREFIX)))
    .map((storageKey) => ({ storageKey, stored: read(storageKey) }))
    .filter(({ stored }) => now - (stored?.aliveAt ?? 0) > ALIVE_MS)
    .map(({ storageKey, stored }) => ({
      storageKey,
      name: nameOf(storageKey, stored),
    }))
    .filter((item) => item.name);

/** Says that this tab sends these files, or with 0 that it stopped. */
export const markSessionsAlive = (
  storageKeys: Iterable<string>,
  aliveAt = Date.now(),
) => {
  for (const storageKey of storageKeys) {
    const stored = read(storageKey);
    if (stored) {
      localStorage.setItem(storageKey, JSON.stringify({ ...stored, aliveAt }));
    }
  }
};
