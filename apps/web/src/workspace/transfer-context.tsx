import { useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import {
  createContext,
  startTransition,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
} from "react";
import { toast } from "@staaash/ui/components/toast";
import { api, read } from "@/lib/api";
import {
  askUploadConflict,
  type UploadConflictChoice,
} from "@/components/upload-conflict-dialog";
import { randomClientId } from "@/lib/client-id";
import { formatBytes } from "@/lib/format-bytes";
import { hashFileInBackground } from "@/lib/transfers/background-checksum";
import {
  queuedFetch,
  queuedXhrUpload,
  readResponseError,
  withTransferSlot,
} from "@/lib/transfers/request-queue";
import {
  cancelInRequest,
  createTransferStore,
  isUnderWay,
  useTransfers,
  type TransferFile,
  type TransferStore,
} from "@/lib/transfers/transfer-list";
import {
  dropSession,
  hasSession,
  markSessionsAlive,
  sessionStorageKeys,
  type StoredUploadSession,
} from "@/lib/transfers/unfinished-uploads";
import { calculateLiveUploadedBytes } from "@/lib/transfers/upload-progress";
import { UploadTaskPool } from "@/lib/transfers/upload-task-pool";
import { groupSentBytes, groupUploads } from "@/lib/transfers/upload-groups";
import {
  getUploadDirectoryPath,
  type FolderUploadSelection,
} from "@/lib/transfers/folder-upload";
import { useRefresh } from "@/lib/use-refresh";
import { shellQuery } from "@/src/queries";

import { useZipDownloads, type ZipDownload } from "./use-zip-downloads";

/** A file on its way into the drive. */
export type Upload = TransferFile & {
  storageMutationKey: string;
  fileId?: string;
  folderId?: string;
  folderUploadRootId?: string;
  /** The folder's name the person uploaded into. */
  destination?: string;
  /** The folder a dropped folder made, when it was not there before. */
  newFolderId?: string;
  /** Where its unfinished session is kept, for a file sent in pieces. */
  sessionKey?: string;
  /** Its batch is over, so the folder's own list speaks for it. */
  landed?: boolean;
  /** The file the person chose to replace, kept for a retry. */
  replace?: ReplaceTarget;
};

/** An existing file an upload takes the place of, as the person saw it. */
type ReplaceTarget = { fileId: string; revision: number };

type TransferContextValue = {
  uploads: TransferStore<Upload>;
  zips: ZipDownload[];
  currentFilesViewFolderId: string | null;
  beginUpload: (
    folderId: string,
    currentPath: string,
    selection: FolderUploadSelection,
    destination?: string,
  ) => Promise<boolean>;
  cancelUploads: (keys: string[]) => void;
  retryUploads: (keys: string[]) => void;
  /** Takes finished and failed files off the list. */
  clearUploads: () => void;
  handleDownload: (ids: string[]) => void;
  dismissZip: (key: string) => void;
  registerFileInput: (el: HTMLInputElement | null, folderId?: string) => void;
};

// One resumable piece: no browser request goes over Cloudflare's 100 MiB cap.
const CHUNKED_UPLOAD_THRESHOLD = 32 * 1024 * 1024;
const CHUNK_SIZE = 10 * 1024 * 1024;
const PARALLEL_UPLOAD_CHUNKS = 3;
const REFRESH_MS = 3_000;
const ALIVE_EVERY_MS = 10_000;

const CHECKING = "Checking the file";
const PREPARING = "Preparing folders";

type CompletedUploadChunk = {
  chunkIndex: number;
  startByte: number;
  endByte: number;
  sizeBytes: number;
};

type ResumableSessionResponse = {
  id: string;
  receivedBytes: number;
  totalSizeBytes?: number;
  protocolVersion: number;
  chunkSizeBytes: number | null;
  completedChunks: CompletedUploadChunk[];
};

type EnsureFolderPathsResponse = {
  folders: Array<{
    path: string;
    folderId: string;
  }>;
};

type UploadRequest = Pick<
  Upload,
  "key" | "storageMutationKey" | "file" | "replace"
>;

/**
 * A failed Replace may have failed because the file changed after the person
 * chose. A retry asks again about those, and keeps the answer for the rest.
 * Null means skip.
 */
const askReplaceAgain = async (folderId: string, rows: Upload[]) => {
  const taken = await findNameConflicts(
    folderId,
    rows.map(({ file }) => file.name),
  ).catch(() => null);
  const byName = new Map(taken?.map((item) => [item.name, item]));
  const changed = rows.filter(({ file, replace }) => {
    const now = byName.get(file.name);
    return (
      taken &&
      (now?.id !== replace?.fileId ||
        now?.storageRevision !== replace?.revision)
    );
  });
  if (changed.length === 0) return rows;
  const settled = await settleNameConflicts(
    folderId,
    getUploadDirectoryPath(rows[0]!.name).split("/").at(-1) ||
      (rows[0]!.destination ?? "this folder"),
    changed.map(({ key, file }) => ({ key, file })),
  );
  const answers = new Map(settled.map((answer) => [answer.key, answer]));
  return rows.map((row) => {
    if (!changed.includes(row)) return row;
    const answer = answers.get(row.key);
    // A new target is a new change; the old key would replay the old one.
    return answer
      ? {
          ...row,
          replace: answer.replace,
          storageMutationKey: randomClientId(),
        }
      : null;
  });
};

const NAME_CHECK_BATCH = 1000;

const findNameConflicts = async (folderId: string, names: string[]) => {
  const taken = [];
  for (let start = 0; start < names.length; start += NAME_CHECK_BATCH) {
    const result = await read(
      api.api.files.folders[":folderId"]["name-conflicts"].$post({
        param: { folderId },
        json: { names: names.slice(start, start + NAME_CHECK_BATCH) },
      }),
    );
    taken.push(...result.taken);
  }
  return taken;
};

/**
 * Looks like the content a lost file had, so there is nothing to ask. The
 * server compares the checksums: the same content goes back into the file,
 * and anything else is kept beside it.
 */
const mayRepair = (
  file: File,
  lost: { sizeBytes: number; checksum: string | null } | null,
) => lost?.checksum != null && lost.sizeBytes === file.size;

/**
 * Asks about every name already taken in the folder. Skipped files drop out;
 * the others carry the file they replace, or nothing to keep both.
 */
// One branch per answer the person can give.
// fallow-ignore-next-line complexity
const askNameConflicts = async <T extends { file: File }>(
  folderId: string,
  folderName: string,
  uploads: T[],
): Promise<Array<T & { replace?: ReplaceTarget }>> => {
  let taken: Awaited<ReturnType<typeof findNameConflicts>>;
  try {
    taken = await findNameConflicts(
      folderId,
      uploads.map((upload) => upload.file.name),
    );
  } catch {
    // Without an answer every upload keeps both, which loses nothing.
    return uploads;
  }
  const byName = new Map(taken.map((item) => [item.name, item]));
  const clashing = uploads.filter((upload) => {
    const conflict = byName.get(upload.file.name);
    return conflict && !mayRepair(upload.file, conflict.lostContent);
  });
  const settled: Array<T & { replace?: ReplaceTarget }> = [];
  let sticky: UploadConflictChoice | null = null;
  for (const upload of uploads) {
    const conflict = byName.get(upload.file.name);
    if (!conflict || mayRepair(upload.file, conflict.lostContent)) {
      settled.push(upload);
      continue;
    }
    const remaining = clashing.length - clashing.indexOf(upload) - 1;
    let choice = sticky;
    if (!choice) {
      const answer = await askUploadConflict({
        name: upload.file.name,
        folderName,
        takenByFolder: conflict.kind === "folder",
        contentMissing: conflict.lostContent !== null,
        remaining,
      });
      choice = answer.choice;
      if (answer.forAll) sticky = answer.choice;
    }
    if (choice === "skip") continue;
    settled.push(
      choice === "replace" && conflict.kind === "file"
        ? {
            ...upload,
            replace: {
              fileId: conflict.id,
              revision: conflict.storageRevision,
            },
          }
        : upload,
    );
  }
  return settled;
};

let asking: Promise<unknown> = Promise.resolve();

/**
 * One batch asks at a time: the dialog shows one question, so a second drop
 * waits for the first batch's answers instead of replacing its question.
 */
const settleNameConflicts = <T extends { file: File }>(
  folderId: string,
  folderName: string,
  uploads: T[],
) => {
  const run = asking.then(() =>
    askNameConflicts(folderId, folderName, uploads),
  );
  asking = run.catch(() => undefined);
  return run;
};

const groupBy = <T,>(items: T[], keyOf: (item: T) => string | undefined) => {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const key = keyOf(item);
    if (key === undefined) continue;
    const group = groups.get(key);
    if (group) group.push(item);
    else groups.set(key, [item]);
  }
  return groups;
};

/** The files of a dropped folder whose names are taken, with what holds them. */
const findDroppedConflicts = async (
  rows: Upload[],
  folderIdOf: (row: Upload) => string,
) => {
  const byFolder = groupBy(rows, folderIdOf);
  const found = await Promise.all(
    [...byFolder].map(async ([folderId, group]) => {
      const taken = await withTransferSlot("poll", () =>
        findNameConflicts(
          folderId,
          group.map(({ file }) => file.name),
        ),
      );
      const byName = new Map(taken.map((item) => [item.name, item]));
      return group.flatMap((row) => {
        const conflict = byName.get(row.file.name);
        if (!conflict) return [];
        // Next to a folder with the name, a file can only keep both.
        const canReplace =
          conflict.kind === "file" &&
          !mayRepair(row.file, conflict.lostContent);
        return {
          key: row.key,
          name: row.file.name,
          contentMissing: canReplace && conflict.lostContent !== null,
          replace: canReplace
            ? { fileId: conflict.id, revision: conflict.storageRevision }
            : undefined,
        };
      });
    }),
  );
  return found.flat();
};

/**
 * Asks once for a whole dropped folder. Says what each file with a taken name
 * replaces, or null for a file to leave out; the rest keeps both.
 */
const settleDroppedFolder = (
  folderName: string,
  rows: Upload[],
  folderIdOf: (row: Upload) => string,
  isCancelled: (row: { key: string }) => boolean,
) => {
  const run = asking.then(async () => {
    // Without every answer the whole folder keeps both, which loses nothing.
    const found = await findDroppedConflicts(
      rows.filter((row) => !isCancelled(row)),
      folderIdOf,
    ).catch(() => []);
    const clashes = found.filter((clash) => !isCancelled(clash));
    const first = clashes.find(({ replace }) => replace);
    if (!first) return new Map<string, ReplaceTarget | undefined | null>();
    const { choice } = await askUploadConflict({
      name: first.name,
      folderName,
      takenByFolder: false,
      contentMissing: clashes.some(({ contentMissing }) => contentMissing),
      remaining: 0,
      dropped: {
        taken: clashes.length,
        free: rows.filter((row) => !isCancelled(row)).length - clashes.length,
      },
    });
    return new Map(
      choice === "keep"
        ? []
        : clashes.map(({ key, replace }) => [
            key,
            choice === "replace" ? replace : null,
          ]),
    );
  });
  asking = run.catch(() => undefined);
  return run;
};

const isAbortError = (error: unknown) =>
  error instanceof DOMException && error.name === "AbortError";

const ensureUploadFolders = async ({
  folderId,
  paths,
}: {
  folderId: string;
  paths: string[];
}): Promise<EnsureFolderPathsResponse> => {
  const response = await queuedFetch(
    "upload",
    "/api/files/folders/ensure",
    {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
        "Idempotency-Key": randomClientId(),
      },
      body: JSON.stringify({ folderId, paths }),
    },
    { retries: 3, backoffMs: 500 },
  );
  if (!response.ok) {
    throw new Error(
      await readResponseError(response, "Failed to prepare upload folders"),
    );
  }
  return (await response.json()) as EnsureFolderPathsResponse;
};

/** The first folder of a path, or the whole of it. */
const topOf = (path: string) => path.split("/")[0]!;

/** The dropped files that can't clash, as the name they come under is free. */
const filesUnderFreeNames = async (
  folderId: string,
  files: FolderUploadSelection["files"],
) => {
  const tops = new Set(files.map(({ relativePath }) => topOf(relativePath)));
  const taken = await findNameConflicts(folderId, [...tops]).catch(() => null);
  // Without an answer nothing is made, so no empty folder stays behind.
  const old = new Set(taken?.map(({ name }) => name));
  return files.filter(({ relativePath }) => !old.has(topOf(relativePath)));
};

const groupBody = (
  members: UploadRequest[],
  folderId: string,
  currentPath: string,
) => {
  const formData = new FormData();
  formData.append("folderId", folderId);
  formData.append("redirectTo", currentPath);
  formData.append(
    "manifest",
    JSON.stringify(
      members.map(({ key, storageMutationKey, file, replace }) => ({
        clientKey: key,
        idempotencyKey: storageMutationKey,
        originalName: file.name,
        // A name taken after the person was asked keeps both.
        conflictStrategy: replace ? "replace" : "safeRename",
        ...(replace
          ? { ifFileId: replace.fileId, ifRevision: replace.revision }
          : {}),
        clientModifiedAt: new Date(file.lastModified).toISOString(),
      })),
    ),
  );
  for (const { file } of members) formData.append("files", file);
  return formData;
};

const createResumableUploadSession = async ({
  folderId,
  file,
  replace,
  idempotencyKey,
  signal,
}: {
  folderId: string;
  file: File;
  replace?: ReplaceTarget;
  idempotencyKey: string;
  signal: AbortSignal;
}): Promise<ResumableSessionResponse> => {
  const response = await queuedFetch(
    "upload",
    "/api/uploads/sessions",
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        // The upload's own key, so a retry or a Retry click after a lost reply
        // gets the first session back instead of reserving the space again.
        "Idempotency-Key": idempotencyKey,
      },
      body: JSON.stringify({
        folderId,
        originalName: file.name,
        mimeType: file.type || "application/octet-stream",
        totalSizeBytes: file.size,
        conflictStrategy: replace ? "replace" : "safeRename",
        clientModifiedAt: new Date(file.lastModified).toISOString(),
      }),
    },
    {
      retries: 3,
      backoffMs: 500,
      signal,
      shouldRetry: (response) => response.headers.has("retry-after"),
    },
  );
  if (!response.ok) {
    throw new Error(
      await readResponseError(response, "Failed to start upload"),
    );
  }
  return (await response.json()) as ResumableSessionResponse;
};

const uploadResumableChunk = async ({
  sessionId,
  startByte,
  endByte,
  totalSizeBytes,
  body,
  signal,
  onProgress,
}: {
  sessionId: string;
  startByte: number;
  endByte: number;
  totalSizeBytes: number;
  body: Blob;
  signal: AbortSignal;
  onProgress?: (loaded: number, total: number) => void;
}): Promise<{ receivedBytes: number }> => {
  const result = await queuedXhrUpload({
    url: `/api/uploads/sessions/${sessionId}`,
    method: "PATCH",
    headers: {
      "Content-Type": "application/octet-stream",
      "Content-Range": `bytes ${startByte}-${endByte - 1}/${totalSizeBytes}`,
    },
    body,
    signal,
    onProgress,
    retries: 3,
    backoffMs: 500,
  });
  if (result.status < 200 || result.status >= 300) {
    let message = "Chunk upload failed";
    try {
      message = JSON.parse(result.responseText)?.error ?? message;
    } catch {
      /* ignore */
    }
    throw new Error(message);
  }
  return JSON.parse(result.responseText) as { receivedBytes: number };
};

const completeResumableUploadSession = async ({
  sessionId,
  expectedChecksum,
  replace,
  signal,
}: {
  sessionId: string;
  expectedChecksum?: string;
  replace?: ReplaceTarget;
  signal: AbortSignal;
}): Promise<{ id?: string }> => {
  const body = {
    ...(expectedChecksum ? { expectedChecksum } : {}),
    ...(replace
      ? { ifFileId: replace.fileId, ifRevision: replace.revision }
      : {}),
  };
  const hasBody = Object.keys(body).length > 0;
  const response = await queuedFetch(
    "upload",
    `/api/uploads/sessions/${sessionId}/complete`,
    {
      method: "POST",
      headers: hasBody
        ? {
            Accept: "application/json",
            "Content-Type": "application/json",
          }
        : { Accept: "application/json" },
      body: hasBody ? JSON.stringify(body) : undefined,
    },
    {
      retries: 3,
      backoffMs: 500,
      signal,
      shouldRetry: (response) => response.headers.has("retry-after"),
    },
  );
  if (!response.ok) {
    throw new Error(
      await readResponseError(response, "Failed to complete upload"),
    );
  }
  return (await response.json()) as { id?: string };
};

// ---------------------------------------------------------------------------
// Context
// ---------------------------------------------------------------------------

const TransferContext = createContext<TransferContextValue | null>(null);

export function useTransferContext() {
  const ctx = useContext(TransferContext);
  if (!ctx)
    throw new Error("useTransferContext must be inside TransferProvider");
  return ctx;
}

export function useUploads<T>(
  select: (uploads: Upload[]) => T,
  isEqual?: (a: T, b: T) => boolean,
) {
  return useTransfers(useTransferContext().uploads, select, isEqual);
}

// ---------------------------------------------------------------------------
// Provider
// ---------------------------------------------------------------------------

// Every step of an upload shares the same list, keys and requests.
// fallow-ignore-next-line complexity
export function TransferProvider({ children }: { children: React.ReactNode }) {
  const navigate = useNavigate();
  const refresh = useRefresh();
  const queryClient = useQueryClient();
  const [uploads] = useState(() => createTransferStore<Upload>());
  const { zips, handleDownload, dismissZip } = useZipDownloads();
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const uploadAbortControllers = useRef(new Map<string, AbortController>());
  // Requests for a group whose files have started to travel.
  const groupsUnderWay = useRef(new WeakSet<AbortController>());
  const groupsSentOnce = useRef(new WeakSet<AbortController>());
  const cancelledKeys = useRef(new Set<string>());
  const activeSessions = useRef(new Set<string>());
  const [currentFilesViewFolderId, setCurrentFilesViewFolderId] = useState<
    string | null
  >(null);

  const patch = (key: string, change: Partial<Upload>) =>
    uploads.patch([key], () => change);

  const markFailed = (keys: Iterable<string>, error: unknown) =>
    uploads.patch(keys, () => ({
      status: "failed",
      error: error instanceof Error ? error.message : "Upload failed",
      note: undefined,
    }));

  const markSent = (fileIds: Map<string, string | undefined>) => {
    uploads.patch(fileIds.keys(), (upload) => ({
      status: "sent",
      sentBytes: upload.file.size,
      fileId: fileIds.get(upload.key),
      note: undefined,
    }));
    refreshSoon();
  };

  // The page shows each file in its place already, so the list behind it only
  // needs a look now and then until the last one is in.
  const refreshTimer = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  );
  const refreshSoon = () => {
    refreshTimer.current ??= setTimeout(() => {
      refreshTimer.current = undefined;
      startTransition(() => void refresh());
    }, REFRESH_MS);
  };

  const busy = useTransfers(uploads, (files) => files.some(isUnderWay));
  useEffect(() => {
    if (busy) {
      const stayAlive = () => markSessionsAlive(activeSessions.current);
      const goQuiet = () => markSessionsAlive(activeSessions.current, 0);
      const timer = setInterval(stayAlive, ALIVE_EVERY_MS);
      window.addEventListener("pagehide", goQuiet);
      return () => {
        clearInterval(timer);
        window.removeEventListener("pagehide", goQuiet);
      };
    }
    const landing = uploads
      .get()
      .filter((upload) => !upload.landed)
      .map((upload) => upload.key);
    if (landing.length === 0) return;
    clearTimeout(refreshTimer.current);
    refreshTimer.current = undefined;
    void refresh().finally(() =>
      uploads.patch(landing, () => ({ landed: true })),
    );
  }, [busy, refresh, uploads]);

  const registerFileInput = useCallback(
    (el: HTMLInputElement | null, folderId?: string) => {
      fileInputRef.current = el;
      setCurrentFilesViewFolderId(folderId ?? null);
    },
    [],
  );

  // ---- staaash:upload-click ----
  useEffect(() => {
    const handler = () => {
      if (fileInputRef.current) {
        fileInputRef.current.click();
      } else {
        void navigate({ href: "/files?upload=1" });
      }
    };
    window.addEventListener("staaash:upload-click", handler);
    return () => window.removeEventListener("staaash:upload-click", handler);
  }, [navigate]);

  useEffect(() => {
    const controllers = uploadAbortControllers.current;
    return () => {
      for (const controller of controllers.values()) controller.abort();
      controllers.clear();
      clearTimeout(refreshTimer.current);
    };
  }, []);

  // ---- Upload ----

  const saySaved = (name: string) =>
    toast.error(`${name} was already uploaded, so it stayed in the folder.`);

  /** A file cancelled after its bytes were sent goes to the trash instead. */
  const trashCancelled = async (fileId: string, name: string) => {
    // Revision 0 is a file this upload made. An older one it repaired stays.
    const response = await queuedFetch(
      "upload",
      `/api/files/files/${fileId}/trash?ifRevision=0`,
      { method: "POST", headers: { Accept: "application/json" } },
      { retries: 3, backoffMs: 500 },
    ).catch(() => null);
    if (!response?.ok) saySaved(name);
    refreshSoon();
  };

  // One request for a group of small files. Each file keeps its own retry
  // key, so a retry of one file replays what the group saved.
  // Each branch is one upload outcome the user can see.
  // fallow-ignore-next-line complexity
  const uploadGroup = async (
    members: UploadRequest[],
    folderId: string,
    currentPath: string,
  ) => {
    const controller = new AbortController();
    for (const { key } of members) {
      uploadAbortControllers.current.get(key)?.abort();
      uploadAbortControllers.current.set(key, controller);
    }
    // A file cancelled from the list no longer belongs to this request.
    const owned = () =>
      members.filter(
        ({ key }) => uploadAbortControllers.current.get(key) === controller,
      );
    const release = () => {
      const remaining = owned();
      for (const { key } of remaining)
        uploadAbortControllers.current.delete(key);
      return remaining;
    };
    let inRequest: UploadRequest[] | null = null;

    let result: Awaited<ReturnType<typeof queuedXhrUpload>>;
    try {
      result = await queuedXhrUpload({
        url: "/api/files/files",
        signal: controller.signal,
        retries: 3,
        backoffMs: 500,
        // Built when its turn comes, so files cancelled while they waited
        // are left out and the rest never starts over for them. A retry sends
        // the same files: the server may have saved them all before.
        body: () => {
          inRequest ??= owned();
          groupsUnderWay.current.add(controller);
          return groupBody(inRequest, folderId, currentPath);
        },
        onProgress: (loaded, total) => {
          if (loaded >= total) groupsSentOnce.current.add(controller);
          const sending = inRequest ?? members;
          const sent = groupSentBytes(
            sending.map(({ file }) => file.size),
            loaded,
            total,
          );
          const sentBytes = new Map(
            sending.map(({ key }, index) => [key, sent[index]!]),
          );
          uploads.patch(sentBytes.keys(), (upload) =>
            isUnderWay(upload)
              ? {
                  status: sentBytes.get(upload.key) ? "sending" : "waiting",
                  sentBytes: sentBytes.get(upload.key),
                }
              : {},
          );
        },
      });
    } catch (error) {
      const remaining = release();
      if (!isAbortError(error)) {
        markFailed(
          remaining.map(({ key }) => key),
          new Error("Connection failed"),
        );
      } else if (remaining.length > 0) {
        // Someone cancelled a replacement of this group: send the rest again
        // without it.
        startUploads(remaining, folderId, currentPath);
      }
      return;
    }

    const remaining = release();
    let body: {
      error?: string;
      uploadedFiles?: Array<{ id?: string }>;
      conflicts?: Array<{ clientKey?: string }>;
    } = {};
    try {
      body = JSON.parse(result.responseText) ?? {};
    } catch {
      /* ignore */
    }
    const conflicted = new Set(
      (body.conflicts ?? []).map((conflict) => conflict.clientKey),
    );
    const saved =
      (result.status >= 200 && result.status < 300) ||
      (result.status === 409 && conflicted.size > 0);
    if (!saved) {
      markFailed(
        remaining.map(({ key }) => key),
        new Error(body.error ?? "Upload failed"),
      );
      return;
    }
    // Saved files come back in request order, without the conflicts.
    const submitted = inRequest ?? members;
    const fileIds = new Map(
      submitted
        .filter(({ key }) => !conflicted.has(key))
        .map(({ key }, index) => [key, body.uploadedFiles?.[index]?.id]),
    );
    const kept = new Set(remaining.map(({ key }) => key));
    for (const { key, file, replace } of submitted) {
      const fileId = fileIds.get(key);
      if (kept.has(key) || !fileId) continue;
      fileIds.delete(key);
      // A replaced file can't go to the trash: it is the person's own file.
      if (replace) saySaved(file.name);
      else void trashCancelled(fileId, file.name);
    }
    if (fileIds.size > 0) markSent(fileIds);
    markFailed(
      remaining.map(({ key }) => key).filter((key) => conflicted.has(key)),
      new Error(body.error ?? "Upload failed"),
    );
  };

  // Resume, retry, and verify steps of one resumable upload, in order.
  // fallow-ignore-next-line complexity
  const uploadLargeFile = async (
    { key, file, storageMutationKey, replace }: UploadRequest,
    folderId: string,
    signal: AbortSignal,
  ) => {
    // A session is created for one choice, so Keep both never resumes a Replace.
    const { current: sessionKey, legacy: legacySessionKey } =
      sessionStorageKeys(
        folderId,
        file,
        replace ? `:replace:${replace.fileId}:${replace.revision}` : "",
      );
    const forgetSession = () => {
      localStorage.removeItem(sessionKey);
      localStorage.removeItem(legacySessionKey);
    };
    let sessionId: string | null = null;
    const rememberSession = (session: StoredUploadSession) => {
      localStorage.setItem(
        sessionKey,
        JSON.stringify({ ...session, aliveAt: Date.now() }),
      );
      activeSessions.current.add(sessionKey);
      patch(key, { sessionKey });
    };
    /** Cancelled for good, so the server can let go of the bytes it has. */
    const stopped = () => {
      if (!cancelledKeys.current.has(key)) return;
      dropUnlessShared(sessionKey);
      localStorage.removeItem(legacySessionKey);
    };
    const finish = () => {
      activeSessions.current.delete(sessionKey);
      markSessionsAlive([sessionKey], 0);
      if (uploadAbortControllers.current.get(key)?.signal === signal) {
        uploadAbortControllers.current.delete(key);
      }
    };
    const details = {
      fileName: file.name,
      fileSize: file.size,
      lastModified: file.lastModified,
    };
    let receivedBytes = 0;
    let protocolVersion = 2;
    let chunkSizeBytes = CHUNK_SIZE;
    let completedChunks: CompletedUploadChunk[] = [];
    let legacyExpectedChecksum: string | undefined;

    try {
      const storedRaw =
        localStorage.getItem(sessionKey) ??
        (replace ? null : localStorage.getItem(legacySessionKey));
      const stored = JSON.parse(
        storedRaw ?? "null",
      ) as StoredUploadSession | null;
      if (stored?.sessionId) {
        if (stored.expectedChecksum) {
          patch(key, { note: CHECKING });
          const selectedChecksum = await hashFileInBackground(file, signal);
          if (selectedChecksum !== stored.expectedChecksum) {
            throw new Error("LEGACY_UPLOAD_FILE_MISMATCH");
          }
          legacyExpectedChecksum = stored.expectedChecksum;
        }
        const res = await queuedFetch(
          "upload",
          `/api/uploads/sessions/${stored.sessionId}`,
          { headers: { Accept: "application/json" } },
          { retries: 3, backoffMs: 500, signal },
        );
        if (res.ok) {
          const data = (await res.json()) as ResumableSessionResponse;
          sessionId = stored.sessionId;
          receivedBytes = data.receivedBytes;
          protocolVersion = data.protocolVersion ?? 1;
          chunkSizeBytes = data.chunkSizeBytes ?? CHUNK_SIZE;
          completedChunks = data.completedChunks ?? [];
          localStorage.removeItem(legacySessionKey);
          rememberSession({
            sessionId,
            expectedChecksum: stored.expectedChecksum,
            ...details,
          });
          if (receivedBytes > 0) {
            patch(key, {
              sentBytes: receivedBytes,
              note: `Resuming from ${formatBytes(receivedBytes)}`,
            });
          }
        } else {
          forgetSession();
        }
      }
    } catch (error) {
      if (isAbortError(error)) {
        stopped();
        finish();
        return;
      }
      forgetSession();
      patch(key, { note: undefined });
    }

    if (!sessionId) {
      try {
        const data = await createResumableUploadSession({
          folderId,
          file,
          replace,
          idempotencyKey: storageMutationKey,
          signal,
        });
        sessionId = data.id;
        receivedBytes = data.receivedBytes;
        protocolVersion = data.protocolVersion;
        chunkSizeBytes = data.chunkSizeBytes ?? CHUNK_SIZE;
        completedChunks = data.completedChunks;
        rememberSession({ sessionId, ...details });
      } catch (error) {
        if (!isAbortError(error)) markFailed([key], error);
        finish();
        return;
      }
    }

    if (protocolVersion < 2) {
      try {
        if (!legacyExpectedChecksum) {
          patch(key, { note: CHECKING });
          await hashFileInBackground(file, signal);
        }
        while (receivedBytes < file.size) {
          const chunkEnd = Math.min(receivedBytes + CHUNK_SIZE, file.size);
          const data = await uploadResumableChunk({
            sessionId,
            startByte: receivedBytes,
            endByte: chunkEnd,
            totalSizeBytes: file.size,
            body: file.slice(receivedBytes, chunkEnd),
            signal,
          });
          receivedBytes = data.receivedBytes;
          patch(key, {
            status: "sending",
            sentBytes: receivedBytes,
            note: undefined,
          });
        }

        patch(key, { sentBytes: file.size, note: CHECKING });
        const data = await completeResumableUploadSession({
          sessionId,
          replace,
          signal,
        });
        forgetSession();
        markSent(new Map([[key, data.id]]));
      } catch (error) {
        if (isAbortError(error)) stopped();
        else markFailed([key], error);
      } finally {
        finish();
      }
      return;
    }

    const completedIndexes = new Set(
      completedChunks.map((chunk) => chunk.chunkIndex),
    );
    let acknowledgedBytes = completedChunks.reduce(
      (total, chunk) => total + chunk.sizeBytes,
      0,
    );
    const inFlightChunkBytes = new Map<number, number>();
    const pipelineController = new AbortController();
    const abortPipeline = () => pipelineController.abort();
    signal.addEventListener("abort", abortPipeline, { once: true });
    const taskPool = new UploadTaskPool(PARALLEL_UPLOAD_CHUNKS, abortPipeline);
    const publishParallelProgress = () =>
      patch(key, {
        status: "sending",
        sentBytes: calculateLiveUploadedBytes(
          acknowledgedBytes,
          inFlightChunkBytes.values(),
          file.size,
        ),
        note: undefined,
      });

    try {
      const checksum = hashFileInBackground(file, pipelineController.signal);
      // Awaited after the last piece; this only keeps an early failure quiet.
      checksum.catch(() => undefined);
      for (
        let startByte = 0, chunkIndex = 0;
        startByte < file.size;
        startByte += chunkSizeBytes, chunkIndex++
      ) {
        if (signal.aborted) {
          throw new DOMException("Upload cancelled", "AbortError");
        }
        if (completedIndexes.has(chunkIndex)) continue;
        await taskPool.waitForSlot();
        const endByte = Math.min(startByte + chunkSizeBytes, file.size);

        taskPool.start(async () => {
          try {
            await uploadResumableChunk({
              sessionId,
              startByte,
              endByte,
              totalSizeBytes: file.size,
              body: file.slice(startByte, endByte),
              signal: pipelineController.signal,
              onProgress: (loaded) => {
                inFlightChunkBytes.set(chunkIndex, loaded);
                publishParallelProgress();
              },
            });

            inFlightChunkBytes.delete(chunkIndex);
            acknowledgedBytes += endByte - startByte;
            publishParallelProgress();
          } catch (error) {
            inFlightChunkBytes.delete(chunkIndex);
            throw error;
          }
        });
      }
      await taskPool.drain();
      patch(key, { status: "sending", sentBytes: file.size, note: CHECKING });
      const expectedChecksum = await checksum;
      const data = await completeResumableUploadSession({
        sessionId,
        expectedChecksum,
        replace,
        signal,
      });
      forgetSession();
      markSent(new Map([[key, data.id]]));
    } catch (error) {
      if (signal.aborted) stopped();
      else markFailed([key], error);
    } finally {
      signal.removeEventListener("abort", abortPipeline);
      pipelineController.abort();
      finish();
    }
  };

  /** Two rows of one file send into one session, so the last one drops it. */
  const dropUnlessShared = (
    sessionKey: string,
    leaving: ReadonlySet<string> = cancelledKeys.current,
  ) => {
    const shared = uploads
      .get()
      .some(
        (other) => other.sessionKey === sessionKey && !leaving.has(other.key),
      );
    if (!shared) dropSession(sessionKey);
  };

  const startUploads = (
    requests: UploadRequest[],
    folderId: string,
    currentPath: string,
  ) => {
    const small: UploadRequest[] = [];
    for (const request of requests) {
      if (request.file.size < CHUNKED_UPLOAD_THRESHOLD) {
        small.push(request);
        continue;
      }
      uploadAbortControllers.current.get(request.key)?.abort();
      const controller = new AbortController();
      uploadAbortControllers.current.set(request.key, controller);
      void uploadLargeFile(request, folderId, controller.signal);
    }
    for (const group of groupUploads(small)) {
      void uploadGroup(group, folderId, currentPath);
    }
  };

  const readSpace = async () =>
    (await queryClient.fetchQuery({ ...shellQuery, staleTime: 0 })).info;

  /** What to say when the files can't fit, before any of them is sent. */
  // Quota, disk space and what is on its way all count.
  // fallow-ignore-next-line complexity
  const shortageIn = (
    info: Awaited<ReturnType<typeof readSpace>>,
    files: Array<{ file: File; replace?: ReplaceTarget }>,
  ) => {
    const { usedBytes, limitBytes, diskUsedBytes, diskCapacityBytes } = info;
    const left = Math.min(
      // No limit is null or 0.
      Number(limitBytes) > 0
        ? Number(limitBytes) - Number(usedBytes)
        : Infinity,
      diskUsedBytes === null || diskCapacityBytes === null
        ? Infinity
        : Number(diskCapacityBytes) -
            Number(diskUsedBytes) -
            Number(info.diskMarginBytes ?? 0),
    );
    const asked = new Set(files.map(({ file }) => file));
    // The space used already counts a file with a session.
    const onTheWay = uploads
      .get()
      .filter(
        (upload) =>
          isUnderWay(upload) &&
          !asked.has(upload.file) &&
          !hasSession(upload.file),
      )
      .reduce((sum, upload) => sum + upload.file.size - upload.sentBytes, 0);
    const room = Math.max(0, left - onTheWay);
    // The server knows if a replacement has the same content, which is free.
    const needed = files
      .filter(({ file, replace }) => !replace && !hasSession(file))
      .reduce((sum, { file }) => sum + file.size, 0);
    return needed > room
      ? `This needs ${formatBytes(needed)} and you have ${formatBytes(room)} left.`
      : null;
  };

  const findShortage = async (
    files: Array<{ file: File; replace?: ReplaceTarget }>,
  ) => {
    const known = queryClient.getQueryData(shellQuery.queryKey)?.info;
    if (!known || !shortageIn(known, files)) return null;
    // Space may have come free since. Without an answer the server decides.
    const now = await readSpace().catch(() => null);
    return now && shortageIn(now, files);
  };

  /** Resolves once the files are on the list, or with false without room. */
  const beginUpload = async (
    folderId: string,
    currentPath: string,
    selection: FolderUploadSelection,
    destination?: string,
  ) => {
    if (selection.files.length === 0 && selection.directoryPaths.length === 0) {
      return true;
    }
    const folderUpload = selection.directoryPaths.length > 0;
    const start = async (
      files: Array<
        FolderUploadSelection["files"][number] & { replace?: ReplaceTarget }
      >,
    ) => {
      let shortage = await findShortage(files);
      if (shortage && folderUpload) {
        shortage = await findShortage(
          await filesUnderFreeNames(folderId, files),
        );
      }
      if (shortage) {
        toast.error(shortage);
        return false;
      }
      queueUpload(folderId, currentPath, { ...selection, files }, destination);
      return true;
    };
    // What the person skips needs no room, so the question comes first. A
    // dropped folder asks once its folders exist and counts again after that.
    return await (folderUpload
      ? start(selection.files)
      : settleNameConflicts(
          folderId,
          destination ?? "this folder",
          selection.files,
        ).then(start));
  };

  /** Makes the folders a dropped folder needs, and says which ones are new. */
  const prepareFolders = async (
    rootFolderId: string,
    directoryPaths: string[],
  ) => {
    const tops = [...new Set(directoryPaths.map(topOf))];
    const taken = await findNameConflicts(rootFolderId, tops).catch(() => null);
    const { folders } = await ensureUploadFolders({
      folderId: rootFolderId,
      paths: directoryPaths,
    });
    const ids = new Map(folders.map(({ path, folderId }) => [path, folderId]));
    const isNew = (top: string) =>
      taken !== null && !taken.some((item) => item.name === top);
    return {
      idOf: (path: string) => (path === "" ? rootFolderId : ids.get(path)),
      newFolderIdOf: (top: string) => (isNew(top) ? ids.get(top) : undefined),
    };
  };

  /** Sends rows that are on the list, after making the folders they go into. */
  // Folders come first, then the files that go into them.
  // fallow-ignore-next-line complexity
  const sendRows = async (
    rows: Upload[],
    currentPath: string,
    directoryPaths: string[] = [],
  ) => {
    const byRoot = groupBy(rows, (row) =>
      row.folderId ? undefined : row.folderUploadRootId,
    );
    const targets = new Map(rows.map((row) => [row.key, row.folderId]));
    const replacing = new Map<string, ReplaceTarget>();
    for (const [rootFolderId, inRoot] of byRoot) {
      const folders = await prepareFolders(rootFolderId, [
        ...new Set([
          // Names the empty folders too, which no file leads to.
          ...directoryPaths,
          ...inRoot
            .map(({ name }) => getUploadDirectoryPath(name))
            .filter((path) => path !== ""),
        ]),
      ]);
      for (const { key, name } of inRoot) {
        const target = folders.idOf(getUploadDirectoryPath(name));
        if (!target) {
          throw new Error("The upload folder could not be prepared.");
        }
        targets.set(key, target);
      }
      // A folder that is new here can't hold a taken name.
      const intoOld = groupBy(
        inRoot.filter(({ name }) => !folders.newFolderIdOf(topOf(name))),
        ({ name }) => (name.includes("/") ? topOf(name) : ""),
      );
      for (const [top, dropped] of intoOld) {
        const settled = await settleDroppedFolder(
          top || (dropped[0]?.destination ?? "this folder"),
          dropped,
          ({ key }) => targets.get(key)!,
          ({ key }) => cancelledKeys.current.has(key),
        );
        for (const [key, replace] of settled) {
          if (replace) replacing.set(key, replace);
          else if (replace === null) cancelledKeys.current.add(key);
        }
      }
      uploads.set((current) =>
        current.filter(({ key }) => !cancelledKeys.current.has(key)),
      );
      uploads.patch(
        inRoot.map(({ key }) => key),
        ({ key, name }) => ({
          folderId: targets.get(key),
          replace: replacing.get(key),
          newFolderId: name.includes("/")
            ? folders.newFolderIdOf(topOf(name))
            : undefined,
          note: undefined,
        }),
      );
      refreshSoon();
    }
    const ready = () =>
      rows
        .filter(({ key }) => !cancelledKeys.current.has(key))
        .map((row) => ({
          ...row,
          replace: replacing.get(row.key) ?? row.replace,
        }));
    if (byRoot.size > 0) {
      const shortage = await findShortage(ready());
      if (shortage) throw new Error(shortage);
    }
    const byFolder = groupBy(ready(), ({ key }) => targets.get(key));
    for (const [folderId, group] of byFolder) {
      startUploads(group, folderId, currentPath);
    }
  };

  const failRows = (rows: Upload[], error: unknown) =>
    markFailed(
      rows
        .map(({ key }) => key)
        .filter((key) => !cancelledKeys.current.has(key)),
      error,
    );

  const queueUpload = (
    folderId: string,
    currentPath: string,
    selection: {
      files: Array<
        FolderUploadSelection["files"][number] & { replace?: ReplaceTarget }
      >;
      directoryPaths: string[];
    },
    destination?: string,
  ) => {
    const folderUpload = selection.directoryPaths.length > 0;
    if (selection.files.length === 0) {
      if (folderUpload) {
        ensureUploadFolders({ folderId, paths: selection.directoryPaths })
          .then(() => refresh())
          .catch((error: unknown) =>
            toast.error(
              error instanceof Error
                ? error.message
                : "Failed to prepare upload folders",
            ),
          );
      }
      return;
    }
    const rows = selection.files.map(
      ({ file, relativePath, replace }): Upload => ({
        key: randomClientId(),
        storageMutationKey: randomClientId(),
        file,
        name: relativePath,
        replace,
        status: "waiting",
        sentBytes: 0,
        destination,
        folderId: folderUpload ? undefined : folderId,
        folderUploadRootId: folderUpload ? folderId : undefined,
        note: folderUpload ? PREPARING : undefined,
      }),
    );
    // A batch that just finished does not count toward this one.
    uploads.set((current) => [
      ...(current.some(isUnderWay)
        ? current
        : current.filter((upload) => upload.status !== "sent")),
      ...rows,
    ]);
    void sendRows(rows, currentPath, selection.directoryPaths).catch((error) =>
      failRows(rows, error),
    );
  };

  // Waiting, moving, sent and failed files each need their own cleanup.
  // fallow-ignore-next-line complexity
  const cancelUploads = (keys: string[]) => {
    const leaving = new Set(keys);
    const byKey = new Map(uploads.get().map((upload) => [upload.key, upload]));
    const requests = new Map<AbortController, Upload[]>();
    for (const [key, controller] of uploadAbortControllers.current) {
      const upload = byKey.get(key);
      if (!upload) continue;
      requests.set(controller, [...(requests.get(controller) ?? []), upload]);
    }
    for (const key of keys) {
      cancelledKeys.current.add(key);
      uploadAbortControllers.current.delete(key);
      const { status, sessionKey } = byKey.get(key) ?? {};
      if (status === "failed" && sessionKey) {
        dropUnlessShared(sessionKey, leaving);
      }
    }

    // The server may still save a file whose last step was asked for.
    const unsure = new Set<string>();
    for (const [controller, members] of requests) {
      const outcome = members.some(({ key }) => leaving.has(key))
        ? cancelInRequest(
            members,
            leaving,
            groupsUnderWay.current.has(controller),
            groupsSentOnce.current.has(controller),
          )
        : "carry on";
      if (outcome !== "carry on") controller.abort();
      if (outcome === "stop, may be saved") {
        for (const { key } of members) {
          unsure.add(key);
          cancelledKeys.current.delete(key);
        }
      }
    }
    uploads.set((current) =>
      current.filter(({ key }) => !leaving.has(key) || unsure.has(key)),
    );
    if (unsure.size > 0) {
      markFailed(
        unsure,
        new Error(
          "Stopped waiting for confirmation. The file may still finish saving. Retry checks the same upload.",
        ),
      );
      refreshSoon();
    }
  };

  const retryUploads = (keys: string[]) => {
    const again = new Set(keys);
    const rows = uploads
      .get()
      .filter(({ key, status }) => again.has(key) && status === "failed");
    for (const { key } of rows) cancelledKeys.current.delete(key);
    uploads.patch(
      rows.map(({ key }) => key),
      (upload) => ({
        status: "waiting",
        sentBytes: 0,
        landed: false,
        error: undefined,
        note:
          upload.folderUploadRootId && !upload.folderId ? PREPARING : undefined,
      }),
    );
    const asksAgain = (row: Upload) => row.replace && row.folderId;
    const send = (some: Upload[]) =>
      sendRows(some, "").catch((error) => failRows(some, error));
    void send(rows.filter((row) => !asksAgain(row)));
    void (async () => {
      const byFolder = groupBy(rows.filter(asksAgain), (row) => row.folderId);
      for (const [folderId, group] of byFolder) {
        try {
          const settled = await askReplaceAgain(folderId, group);
          const ready = settled.filter((row) => row !== null);
          const kept = new Set(ready.map(({ key }) => key));
          cancelUploads(
            group.map(({ key }) => key).filter((key) => !kept.has(key)),
          );
          for (const { key, replace, storageMutationKey } of ready) {
            patch(key, { replace, storageMutationKey });
          }
          void send(ready);
        } catch (error) {
          failRows(group, error);
        }
      }
    })();
  };

  return (
    <TransferContext.Provider
      value={{
        uploads,
        zips,
        currentFilesViewFolderId,
        beginUpload,
        cancelUploads,
        retryUploads,
        clearUploads: () =>
          uploads.set((current) => current.filter(isUnderWay)),
        handleDownload,
        dismissZip,
        registerFileInput,
      }}
    >
      {children}
    </TransferContext.Provider>
  );
}
