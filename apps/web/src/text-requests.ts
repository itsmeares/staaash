import { randomClientId } from "@/lib/client-id";

import type { TextDraft } from "./text-drafts";
import { readEditableText, revisionOf } from "./text-editing";

export type SavedFile = {
  id: string;
  name: string;
  folderId: string | null;
  sizeBytes: number;
  storageRevision?: number;
};

/** Only on the person's own files: never on a share page. */
export type TextEditOptions = {
  fileId: string;
  /** Where a copy goes when the file can't take the save. */
  folderId: string | null;
  /** Locked keeps no draft in browser storage. */
  locked: boolean;
  /** Opens straight in the editor, as from Edit in a menu or a new file. */
  start?: boolean;
  onSaved: (file: SavedFile) => void;
};

/** The file as the editor opens it, and any draft this browser kept. */
export type EditStart = {
  revision: number;
  base: string;
  draft: TextDraft | null;
};

type Failure = { error?: string; code?: string; details?: unknown };

const readFailure = async (response: Response) =>
  (await response.json().catch(() => ({}))) as Failure;

type TextToEdit =
  | { gone: true }
  | { reason: string }
  | { revision: number; text: string };

/** The whole file as text to edit, with the revision it was read at. */
export async function readTextToEdit(contentHref: string): Promise<TextToEdit> {
  const response = await fetch(contentHref, { cache: "no-store" });
  if (response.status === 404) return { gone: true };
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const revision = revisionOf(response.headers.get("etag"));
  const read = readEditableText(new Uint8Array(await response.arrayBuffer()));
  if (revision === null) return { reason: "This file can't be edited here." };
  if ("reason" in read) return { reason: read.reason };
  return { revision, text: read.text };
}

export type SaveResult =
  | { kind: "saved"; file: SavedFile }
  | { kind: "changed"; folderId: string | null }
  | { kind: "gone" }
  /**
   * lost: the answer never came, so the save may have happened. retry: the
   * server is busy or restarting, so the same save can go again soon.
   */
  | { kind: "failed"; message: string; lost?: boolean; retry?: boolean };

/** One save as sent. The same key and text sent again get the same answer. */
export type SaveAttempt = {
  key: string;
  revision: number;
  text: string | Blob;
};

/**
 * Replaces the file's content, only if it is still at `revision`. Its old
 * content becomes an older version on the server.
 */
export async function saveText(
  fileId: string,
  { key, revision, text }: SaveAttempt,
  /** The office editor's sitting: its later saves keep no more versions. */
  editSession?: string,
): Promise<SaveResult> {
  const query = new URLSearchParams({ ifRevision: String(revision) });
  if (editSession) query.set("editSession", editSession);
  const size = typeof text === "string" ? text.length : text.size;
  let response: Response;
  try {
    response = await fetch(
      `/api/files/files/${encodeURIComponent(fileId)}/content?${query}`,
      {
        method: "POST",
        headers: {
          Accept: "application/json",
          "Content-Type": "application/octet-stream",
          "Idempotency-Key": key,
        },
        body: typeof text === "string" ? new TextEncoder().encode(text) : text,
        // A save that never answers is lost, like a dropped connection: two
        // minutes, plus the upload at 10 KB/s.
        signal: AbortSignal.timeout(120_000 + size / 10),
      },
    );
  } catch {
    return {
      kind: "failed",
      message: "Couldn't reach the server. Try again.",
      lost: true,
    };
  }
  if (response.ok) {
    const saved = (await response.json().catch(() => null)) as {
      file?: SavedFile;
    } | null;
    // Saved or not, the editor can't tell: it keeps the text as unsaved.
    if (!saved?.file)
      return {
        kind: "failed",
        message: "The file couldn't be saved. Try again.",
        lost: true,
      };
    return { kind: "saved", file: saved.file };
  }
  const failure = await readFailure(response);
  if (failure.code === "REVISION_MISMATCH") {
    const details = failure.details as { parentId?: string | null } | undefined;
    return { kind: "changed", folderId: details?.parentId ?? null };
  }
  if (response.status === 404) return { kind: "gone" };
  // A proxy in front answered for a server that didn't: it may have saved.
  const gateway = response.status === 502 || response.status === 504;
  return {
    kind: "failed",
    message: failure.error ?? "The file couldn't be saved. Try again.",
    ...(gateway && { lost: true }),
    ...((gateway || response.status === 503) && { retry: true }),
  };
}

/**
 * A new file made from text. `fail` refuses a taken name; `safeRename`
 * picks "name (1)". No folder means the top of Files.
 */
export async function uploadText({
  folderId,
  name,
  text,
  mimeType = "",
  conflict,
}: {
  folderId: string | null;
  name: string;
  text: string | Blob;
  mimeType?: string;
  conflict: "fail" | "safeRename";
}): Promise<SavedFile> {
  const form = new FormData();
  if (folderId) form.append("folderId", folderId);
  form.append(
    "manifest",
    JSON.stringify([
      { clientKey: "text", originalName: name, conflictStrategy: conflict },
    ]),
  );
  form.append("files", new File([text], name, { type: mimeType }));
  const response = await fetch("/api/files/files", {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Idempotency-Key": randomClientId(),
    },
    body: form,
  });
  if (response.ok) {
    const made = ((await response.json()) as { uploadedFiles: SavedFile[] })
      .uploadedFiles[0];
    if (made) return made;
  }
  const failure = await readFailure(response);
  throw new UploadTextError(
    failure.code === "FILE_NAME_CONFLICT"
      ? "That name is already taken here."
      : (failure.error ?? "The file couldn't be made. Try again."),
    failure.code,
  );
}

export class UploadTextError extends Error {
  constructor(
    message: string,
    readonly code?: string,
  ) {
    super(message);
  }
}
