/**
 * Unsaved edits kept in this browser, so a closed tab or a crash loses
 * nothing. The text the edit started from is written once; after that only
 * the edits are, so a keystroke in a 16 MB file writes a few bytes, not the
 * file. Storage can be missing or full, as in a private window: then there
 * is simply no draft.
 */

const DB_NAME = "staaash-text-drafts";
const BASES = "bases";
const EDITS = "edits";
// A draft nobody came back to in a month is not coming back.
const KEEP_MS = 30 * 24 * 60 * 60 * 1000;

export type TextDraft = {
  revision: number;
  base: string;
  /** A CodeMirror ChangeSet in JSON, from base to the draft. */
  changes: unknown;
  savedAt: number;
};

let opening: Promise<IDBDatabase> | null = null;

const open = () =>
  (opening ??= new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 1);
    request.onupgradeneeded = () => {
      request.result.createObjectStore(BASES);
      request.result.createObjectStore(EDITS);
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  }).catch((error: unknown) => {
    opening = null;
    throw error;
  }));

const run = async <T>(
  stores: string[],
  mode: IDBTransactionMode,
  work: (tx: IDBTransaction) => IDBRequest<T> | void,
) => {
  const tx = (await open()).transaction(stores, mode);
  const request = work(tx);
  return new Promise<T | undefined>((resolve, reject) => {
    tx.oncomplete = () => resolve(request?.result);
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
};

const quietly = async <T>(work: () => Promise<T>) => {
  try {
    return await work();
  } catch {
    return undefined;
  }
};

/** Starts a draft from the text the edit begins with. */
export const startDraft = (fileId: string, revision: number, base: string) =>
  quietly(() =>
    run([BASES, EDITS], "readwrite", (tx) => {
      tx.objectStore(EDITS).delete(fileId);
      tx.objectStore(BASES).put({ revision, base }, fileId);
    }),
  );

export const saveDraftEdits = (fileId: string, changes: unknown) =>
  quietly(() =>
    run([EDITS], "readwrite", (tx) => {
      tx.objectStore(EDITS).put({ changes, savedAt: Date.now() }, fileId);
    }),
  );

export const dropDraft = (fileId: string) =>
  quietly(() =>
    run([BASES, EDITS], "readwrite", (tx) => {
      tx.objectStore(BASES).delete(fileId);
      tx.objectStore(EDITS).delete(fileId);
    }),
  );

/** The draft of a file, if it has edits that were never saved. */
export async function readDraft(fileId: string) {
  const found = await quietly(async () => {
    const tx = (await open()).transaction([BASES, EDITS], "readonly");
    const read = (store: string) =>
      new Promise<unknown>((resolve, reject) => {
        const request = tx.objectStore(store).get(fileId);
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
    const [base, edits] = await Promise.all([read(BASES), read(EDITS)]);
    return { base, edits } as {
      base?: { revision: number; base: string };
      edits?: { changes: unknown; savedAt: number };
    };
  });
  if (!found?.base || !found.edits) return null;
  if (Date.now() - found.edits.savedAt > KEEP_MS) {
    await dropDraft(fileId);
    return null;
  }
  return { ...found.base, ...found.edits } satisfies TextDraft;
}
