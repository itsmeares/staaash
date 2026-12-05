import { randomClientId } from "@/lib/client-id";

/**
 * Unsaved edits kept in this browser, so a closed tab or a crash keeps them
 * when storage allows. The text the edit started from is written once; after
 * that only the edits are, so a pause in typing in a 16 MB file writes a few
 * bytes, not the file. Storage can be missing or full, as in a private
 * window: then there is simply no draft.
 */

const DB_NAME = "staaash-text-drafts";
const BASES = "bases";
const EDITS = "edits";
// A draft nobody came back to in a month is not coming back.
const KEEP_MS = 30 * 24 * 60 * 60 * 1000;

export type TextDraft = {
  id: string;
  /** Names this one write, so clean-up can tell it from a later one. */
  write: string;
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
    request.onsuccess = () => {
      dropOld(request.result);
      resolve(request.result);
    };
    request.onerror = () => reject(request.error);
  }).catch((error: unknown) => {
    opening = null;
    throw error;
  }));

/** On a page's first draft use, so drafts of files never reopened still go. */
const dropOld = (db: IDBDatabase) => {
  const tx = db.transaction([BASES, EDITS], "readwrite");
  const cutoff = Date.now() - KEEP_MS;
  tx.objectStore(EDITS).openCursor().onsuccess = (event) => {
    const cursor = (event.target as IDBRequest<IDBCursorWithValue | null>)
      .result;
    if (!cursor) return;
    if ((cursor.value as { savedAt: number }).savedAt < cutoff) {
      tx.objectStore(BASES).delete(cursor.key);
      cursor.delete();
    }
    cursor.continue();
  };
};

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

/**
 * Writes the edits, and the text they were made on unless it is already
 * stored. `id` names that text: another tab, or this one after a save, may
 * have stored a different one, and edits are only ever kept beside their own.
 */
export const saveDraft = (
  fileId: string,
  draft: { id: string; revision: number; base: string; changes: unknown },
) =>
  quietly(() =>
    run([BASES, EDITS], "readwrite", (tx) => {
      const edits = tx.objectStore(EDITS);
      const stored = edits.get(fileId);
      stored.onsuccess = () => {
        const { id, revision, base, changes } = draft;
        if ((stored.result as { id?: string } | undefined)?.id !== id)
          tx.objectStore(BASES).put({ id, revision, base }, fileId);
        edits.put(
          { id, write: randomClientId(), changes, savedAt: Date.now() },
          fileId,
        );
      };
    }),
  );

/**
 * Removes the draft of a file. With `id`, only a draft this editor wrote:
 * another tab's draft of the same file stays. With `write` too, only that
 * one write of it.
 */
export const dropDraft = (fileId: string, id?: string, write?: string) =>
  quietly(() =>
    run([BASES, EDITS], "readwrite", (tx) => {
      const drop = () => {
        tx.objectStore(BASES).delete(fileId);
        tx.objectStore(EDITS).delete(fileId);
      };
      if (id === undefined) return drop();
      const stored = tx.objectStore(EDITS).get(fileId);
      stored.onsuccess = () => {
        const found = stored.result as
          | { id: string; write?: string }
          | undefined;
        if (found?.id !== id) return;
        if (write === undefined || found.write === write) drop();
      };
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
      base?: { id: string; revision: number; base: string };
      edits?: { id: string; write: string; changes: unknown; savedAt: number };
    };
  });
  // Edits made on another text than the stored one can't be replayed on it.
  if (!found?.base || found.edits?.id !== found.base.id) return null;
  // A tab can stay open past the sweep that runs when drafts first open.
  if (Date.now() - found.edits.savedAt > KEEP_MS) {
    // Only the write read here: an editor may have written fresh edits since.
    await dropDraft(fileId, found.edits.id, found.edits.write);
    return null;
  }
  const { revision, base } = found.base;
  const { id, write, changes, savedAt } = found.edits;
  return { id, write, revision, base, changes, savedAt } satisfies TextDraft;
}
