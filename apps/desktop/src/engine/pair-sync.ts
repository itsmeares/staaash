import { mkdir, rename, rm, stat } from "node:fs/promises";
import path from "node:path";

import { groupUploads } from "@/lib/transfers/upload-groups";

import type {
  Activity,
  EngineStatus,
  Issue,
  SyncPair,
  WaitingFile,
} from "../shared/types";
import type { Api } from "./api";
import { ApiError } from "./api";
import type { SyncLog } from "./log";
import type { LocalEntry, LocalScan } from "./local";
import { hashFile, localPath, sameStat, scanLocal, statLocal } from "./local";
import {
  baseName,
  leftOutOf,
  parentRel,
  pathKey,
  serverNameReason,
} from "./names";
import type { Action, Excluded, Hold, LocalFile } from "./plan";
import { conflictCopyName, dirtyFolders, plan } from "./plan";
import type { RemoteTree, ScopedItem } from "./remote";
import type { BaseEntry, RemoteItem, Store } from "./store";
import type { Throttle, UploadMeter } from "./transfer";
import {
  BatchRefused,
  downloadToTemp,
  freeBytes,
  lanes,
  moveIntoPlace,
  pool,
  SMALL_UPLOAD_BYTES,
  SmallBatch,
  uploadFile,
} from "./transfer";

export type PairContext = {
  api: Api;
  store: Store;
  tree: RemoteTree;
  pair: SyncPair;
  deviceName: string;
  ignore: (name: string) => boolean;
  /** The server refuses names Windows can't hold; see `serverNameReason`. */
  windowsNamesOnly: boolean;
  /** See `PlanInput`. */
  keepsVersions: boolean;
  minFreeBytes: number;
  filesAtOnce: number;
  uploads: Throttle;
  uploadMeter: UploadMeter;
  downloads: Throttle;
  /** Moves a path to the OS trash; the main process owns that API. */
  trash: (file: string) => Promise<void>;
  activity: (update: Activity) => void;
  /** Transfers this round planned and has not started yet. */
  waiting: (waiting: Waiting) => void;
  /** Hands the engine what it can ask of this pass while it runs. */
  attach: (pass: RunningPass) => void;
  scanned: (scan: LocalScan | null) => void;
  resolved: (rel: string) => void;
  notify: (title: string, body: string) => void;
  log: SyncLog;
  /**
   * False once this pair's settings changed, sync paused or the engine is
   * stopping. Checked before every action: the action in flight finishes,
   * and the next pass starts from what is on disk and on the server.
   */
  current: () => boolean;
  /** Aborts transfers when the engine stops; the next run resumes them. */
  signal: AbortSignal;
  /**
   * The smallest upload the server refused for lack of space, shared by every
   * pair in one pass. Quota and staging room belong to the account and the
   * server, not to one folder, and a bigger file cannot fit either.
   */
  full: { size: number; message: string | null };
};

export type Waiting = { files: number; bytes: number; uploadBytes: number };

export type RunningPass = {
  waitingFiles: () => EngineStatus["waitingFiles"];
  /**
   * Leaves out what `pair` newly skips without stopping the pass, so the
   * transfers already moving carry on. False when one of those paths is being
   * worked on: only stopping the pass ends that work.
   */
  skip: (pair: SyncPair) => boolean;
};

/**
 * A backup folder keeps what its server copy took into Locked and never sends
 * it back. Neither does a folder that starts over after a restore: its records
 * are gone, so such a file would look like a new one. A file stays kept while
 * its size, time and inode all match, since a disk reuses inodes; a folder
 * while nothing new is inside it. Anything else at those paths syncs as usual.
 */
const keptFromLocked = (
  store: Store,
  pair: { id: string; mode: string },
  entries: LocalEntry[],
  remote: ScopedItem[],
): Excluded[] => {
  let rows = store.lockedAway(pair.id);
  if (rows.length === 0) return [];
  if (pair.mode !== "upload") {
    // What still has a record, or is back on the server, syncs as usual.
    const known = new Set(
      [...store.baseEntries(pair.id), ...remote].map(({ rel }) => pathKey(rel)),
    );
    rows = rows.filter(({ rel }) => !known.has(pathKey(rel)));
  }
  const here = new Map(entries.map((entry) => [pathKey(entry.rel), entry]));
  const same = new Set(
    rows
      .filter((row) => {
        const entry = here.get(pathKey(row.rel));
        if (entry?.type !== row.type) return false;
        return row.type === "folder"
          ? entry.ino === row.ino
          : sameStat(entry, row);
      })
      .map((row) => pathKey(row.rel)),
  );
  const newInside = dirtyFolders(here.keys(), (key) => same.has(key));
  return rows.flatMap((row) => {
    const key = pathKey(row.rel);
    if (same.has(key) && !newInside.has(key)) {
      return [{ side: "local" as const, rel: row.rel }];
    }
    store.forgetLockedAway(pair.id, row.rel);
    return [];
  });
};

/**
 * The base with the ids and creation times the disk gives now: a folder can be
 * deleted and made again at the same path, and older versions saved no
 * creation time. One transaction, since every single write waits for the disk.
 */
const withCurrentIds = (store: Store, pairId: string, local: LocalEntry[]) => {
  const byPath = new Map(local.map((entry) => [pathKey(entry.rel), entry]));
  return store.transaction(() =>
    store.baseEntries(pairId).map((saved) => {
      const here = byPath.get(pathKey(saved.rel));
      if (
        here?.type !== saved.type ||
        (here.ino === saved.ino && here.born === saved.born) ||
        // A changed file keeps its record until the change is synced.
        (here.type === "file" && !sameStat(here, saved))
      ) {
        return saved;
      }
      const entry = { ...saved, ino: here.ino, born: here.born };
      store.putBase(entry);
      return entry;
    }),
  );
};

/** Enough to find a big file, without a status message the queue's size. */
const LISTED = 100;

export type PairResult = {
  issues: Issue[];
  hold: Hold | null;
  /** Something changed on the server; read the change feed again. */
  pullAgain: boolean;
  /** Some work had to wait, such as a file still being written. */
  retrySoon: boolean;
};

const MAX_ROUNDS = 20;
/** A file written this recently may still be open in the app saving it. */
const SETTLE_MS = 2000;
/** Still being saved. A date ahead of the clock says nothing about that. */
const settling = (local: { mtimeMs: number }) => {
  const age = Date.now() - local.mtimeMs;
  return age >= 0 && age < SETTLE_MS;
};

const hashes = new Map<string, { entry: LocalEntry; checksum: string }>();
/** Files whose group was refused as a whole; each goes alone until it lands. */
const sendAlone = new Set<string>();

/** Refusals that last until the owner fixes the server. */
const NEEDS_OWNER = new Set([
  "STORAGE_RECOVERY_REQUIRED",
  "STORAGE_NOT_WRITABLE",
]);

const serverFull = new Map([
  [
    "USER_STORAGE_QUOTA_EXCEEDED",
    "Your storage on the server is full. Uploads wait until there is space.",
  ],
  [
    "UPLOAD_STORAGE_CAPACITY_EXCEEDED",
    "The server is out of space. Uploads wait until there is room.",
  ],
]);

const uploadSize = (action: Action) =>
  action.kind === "upload" || action.kind === "keep-mine"
    ? action.local.size
    : null;

const transferSize = (action: Action) =>
  action.kind === "download" ? (action.remote.size ?? 0) : uploadSize(action);

const pathsOf = (action: Action) =>
  "rel" in action ? [action.rel] : [action.from, action.to];

/**
 * New small files of one folder go up together, as the web app sends them.
 * A replacement goes alone: the server checks its revision on its own.
 */
const smallGroups = (actions: Action[], alone: (rel: string) => boolean) => {
  const groups: Action[][] = [];
  const byFolder = new Map<
    string,
    { file: { size: number }; action: Action }[]
  >();
  for (const action of actions) {
    if (action.kind !== "upload" || action.replace || alone(action.rel)) {
      groups.push([action]);
      continue;
    }
    const folder = pathKey(parentRel(action.rel));
    const uploads = byFolder.get(folder) ?? [];
    uploads.push({ file: { size: action.local.size }, action });
    byFolder.set(folder, uploads);
  }
  for (const uploads of byFolder.values())
    for (const group of groupUploads(uploads))
      groups.push(group.map((each) => each.action));
  return groups;
};

/** Downloads, big uploads and small uploads each get their own lane. */
const transferLanes = (
  actions: Action[],
  filesAtOnce: number,
  alone: (rel: string) => boolean,
) => {
  const sizes = lanes(filesAtOnce);
  const lane = (action: Action) => {
    const size = uploadSize(action);
    if (size === null) return "downloads";
    return size <= SMALL_UPLOAD_BYTES ? "smallUploads" : "bigUploads";
  };
  return (Object.keys(sizes) as (keyof typeof sizes)[]).map((name) => {
    const items = actions.filter((action) => lane(action) === name);
    return {
      items:
        name === "smallUploads"
          ? smallGroups(items, alone)
          : items.map((action) => [action]),
      size: sizes[name],
    };
  });
};

const diskMessage = (error: NodeJS.ErrnoException) =>
  error.code === "ENOSPC"
    ? "This computer is out of space."
    : error.code === "EBUSY" || error.code === "EPERM"
      ? "Another app is using this file. Trying again soon."
      : error.code === "EACCES"
        ? "Staaash isn't allowed to read or write this."
        : error.code === "ENAMETOOLONG"
          ? "The name or path is too long."
          : `Couldn't use this file (${error.code ?? "disk error"}).`;

type Outcome = Pick<Activity, "state" | "reason">;

const changed: Outcome = {
  state: "waiting",
  reason: "Changed on the server. Checking again.",
};
const changedHere: Outcome = {
  state: "waiting",
  reason: "Changed on this computer. Checking again.",
};
const paused: Outcome = {
  state: "waiting",
  reason: "Paused.",
};

/** Words for an error the engine does not expect; the sync log has the rest. */
const unexpected = (error: unknown) =>
  error instanceof TypeError && error.message === "fetch failed"
    ? "Lost the connection to the server."
    : error instanceof Error
      ? error.message
      : String(error);

const remoteFromUpload = (
  file: {
    id: string;
    folderId: string | null;
    name: string;
    sizeBytes: number;
    storageRevision?: number;
    clientModifiedAt?: string | null;
  },
  checksum: string | null,
): RemoteItem => ({
  id: file.id,
  type: "file",
  parentId: file.folderId,
  name: file.name,
  size: file.sizeBytes,
  checksum,
  rev: file.storageRevision ?? 0,
  modifiedAt: file.clientModifiedAt
    ? new Date(file.clientModifiedAt).getTime()
    : null,
});

const remoteFromFolder = (folder: {
  id: string;
  parentId: string | null;
  name: string;
  storageRevision?: number;
}): RemoteItem => ({
  id: folder.id,
  type: "folder",
  parentId: folder.parentId,
  name: folder.name,
  size: null,
  checksum: null,
  rev: folder.storageRevision ?? 0,
  modifiedAt: null,
});

const order: Record<Action["kind"], number> = {
  "move-local": 0,
  "move-remote": 0,
  mkdir: 1,
  "create-remote-folder": 1,
  link: 2,
  forget: 2,
  close: 2,
  "conflict-copy": 3,
  download: 4,
  upload: 4,
  "keep-mine": 4,
  "trash-local": 5,
  "trash-remote": 5,
};

/** Where `id` is under `rootId`, or null when it is not under it. */
export const relUnder = (tree: RemoteTree, rootId: string, id: string) => {
  const names: string[] = [];
  for (let item = tree.items.get(id); item;) {
    names.unshift(item.name);
    if (item.parentId === rootId) return names.join("/");
    item = item.parentId ? tree.items.get(item.parentId) : undefined;
  }
  return null;
};

/**
 * What a pair leaves out. The open files folder keeps only the opened files,
 * where the server and this computer last had them, and the folders that
 * hold them, plus conflict copies and copies from before a restore on their
 * way to the server.
 */
export const rulesOf = (
  pair: SyncPair,
  tree: RemoteTree,
  store: Store,
): ReturnType<typeof leftOutOf> => {
  if (!pair.opened) return leftOutOf(pair);
  const ids = new Set(store.openedFiles().map((row) => row.fileId));
  const kept = new Set<string>();
  const keep = (rel: string) => {
    for (let at = rel; at; at = parentRel(at)) kept.add(pathKey(at));
  };
  for (const id of ids) {
    const rel = relUnder(tree, pair.remoteFolderId, id);
    if (rel) keep(rel);
  }
  for (const entry of store.baseEntries(pair.id) as BaseEntry[])
    if (ids.has(entry.remoteId)) keep(entry.rel);
  for (const conflict of store.conflicts())
    if (conflict.pairId === pair.id) keep(conflict.copyRel);
  for (const rel of store.leftOpen(pair.id)) keep(rel);
  const local = (rel: string) => !kept.has(pathKey(rel));
  return {
    ids: new Set(),
    local,
    remote: (id: string, rel: string) => !ids.has(id) && local(rel),
  };
};

/** Brings one pair in line, planning again after each batch of actions. */
// The plan-and-run loop for one pair, with its two stop checks.
// fallow-ignore-next-line complexity
export const syncPair = async (ctx: PairContext): Promise<PairResult> => {
  const { pair, store, tree, api } = ctx;
  let issues: Issue[] = [];
  const resolved = (rel: string) => {
    sendAlone.delete(keyOf(rel));
    issues = issues.filter(
      (each) =>
        each.source !== "operation" || pathKey(each.rel) !== pathKey(rel),
    );
    ctx.resolved(rel);
  };
  // Each round plans again, so the same problem can come up more than once.
  const issue = (
    rel: string,
    kind: Issue["kind"],
    message: string,
    source: Issue["source"] = "operation",
  ) => {
    if (source === "operation") {
      issues = issues.filter(
        (each) => each.source !== source || pathKey(each.rel) !== pathKey(rel),
      );
    }
    const seen = issues.some(
      (each) =>
        each.rel === rel &&
        each.source === source &&
        each.kind === kind &&
        each.message === message,
    );
    if (!seen) issues.push({ pairId: pair.id, rel, source, kind, message });
  };
  // One "server full" issue per folder, with the latest reason.
  const serverFullIssue = (message: string) => {
    issues = issues.filter((each) => each.rel !== "" || each.kind !== "quota");
    issue("", "quota", message, "scan");
  };
  const waits = (action: Action) => {
    const size = uploadSize(action);
    return size !== null && size >= ctx.full.size;
  };
  let pullAgain = false;
  /** A group was refused as a whole; its files go alone in the next round. */
  let splitGroup = false;

  const rootStats = await stat(pair.localPath).catch(() => null);
  if (!rootStats?.isDirectory()) {
    ctx.scanned(null);
    issue(
      "",
      "folder-missing",
      `${pair.localPath} is missing. Reconnect the drive, or remove this folder in Settings.`,
      "scan",
    );
    return { issues, hold: null, pullAgain, retrySoon: false };
  }
  if (store.getMeta(`gone:${pair.id}`)) {
    issue(
      "",
      "server-folder-gone",
      `${pair.remoteLabel} was removed from the server, so it isn't syncing. Restore it in your drive, or stop syncing it.`,
      "scan",
    );
    return { issues, hold: null, pullAgain, retrySoon: false };
  }

  // Ends the running transfers when the engine stops, or when one of them
  // hits an error that ends the pass.
  const fatal = new AbortController();
  const transfers = AbortSignal.any([ctx.signal, fatal.signal]);

  const keyOf = (rel: string) => `${pair.id}\0${rel}`;
  // Server folder ids by path key, rebuilt every round.
  let folderIds = new Map<string, string>();
  const remoteIdAt = (rel: string) =>
    rel ? (folderIds.get(pathKey(rel)) ?? null) : pair.remoteFolderId;
  const putBase = (
    rel: string,
    local: LocalEntry,
    remote: RemoteItem,
    checksum: string | null,
  ) =>
    store.putBase({
      pairId: pair.id,
      rel,
      type: remote.type,
      remoteId: remote.id,
      rev: remote.rev,
      checksum,
      size: local.size,
      mtimeMs: local.mtimeMs,
      ino: local.ino,
      born: local.born,
    });

  /** An opened copy got another id on the server. It is still the opened one. */
  const stayOpen = (rel: string, remoteId: string) => {
    store.markOpened(remoteId, Date.now());
    store.setLeftOpen(
      pair.id,
      store.leftOpen(pair.id).filter((left) => left !== rel),
    );
  };

  /**
   * Treats a refusal from the server as "look again", and a local disk error
   * (a locked file, no permission, a full disk) as a problem with this one
   * path. Anything else ends this folder's run, and the engine decides why.
   * Says whether the action is tried again later on its own, and why.
   */
  // One branch per server refusal the engine retries.
  // fallow-ignore-next-line complexity
  const tolerate = (
    error: unknown,
    rel: string,
    size: number | null = null,
  ): Outcome => {
    const local = error as NodeJS.ErrnoException;
    if (typeof local.syscall === "string") {
      const reason = diskMessage(local);
      issue(rel, "error", reason);
      return { state: "failed", reason };
    }
    if (error instanceof BatchRefused) {
      ctx.log(`the server refused a group with ${rel}`, error.refusal);
      sendAlone.add(keyOf(rel));
      splitGroup = true;
      // No room for the group. Each file alone raises the issue if it still
      // does not fit, so a later success leaves no stale warning.
      const full = serverFull.get(error.refusal.code ?? "");
      return {
        state: "waiting",
        reason: full ?? "Sending this file on its own.",
      };
    }
    if (!(error instanceof ApiError)) throw error;
    // The row shows a short reason; the server's full answer goes here.
    ctx.log(`the server refused ${rel}`, error);
    if (error.code === "REVISION_MISMATCH") {
      const details = (error.body?.details ?? null) as {
        id: string;
        storageRevision: number;
        contentChecksum: string | null;
      } | null;
      const known = details ? tree.items.get(details.id) : undefined;
      // Only the revision moved (a parent was renamed): take the new one.
      if (known && details && details.contentChecksum === known.checksum) {
        tree.set({ ...known, rev: details.storageRevision });
      }
      pullAgain = true;
      return changed;
    }
    // Too many uploads in flight, or the server still finishing a change or
    // too busy to take one: try again soon. A 503 that needs the owner stays
    // a problem the person sees.
    if (
      error.status === 429 ||
      (error.status === 503 && !NEEDS_OWNER.has(error.code ?? ""))
    ) {
      retrySoon = true;
      return {
        state: "waiting",
        reason: "The server is busy. Trying again soon.",
      };
    }
    const full = serverFull.get(error.code ?? "");
    if (full) {
      if (size !== null) ctx.full.size = Math.min(ctx.full.size, size);
      ctx.full.message = full;
      serverFullIssue(full);
      return { state: "waiting", reason: full };
    }
    if (error.status === 404 || error.status === 409) {
      pullAgain = true;
      return changed;
    }
    issue(rel, "error", error.message);
    return { state: "failed", reason: error.message };
  };

  type Of<K extends Action["kind"]> = Extract<Action, { kind: K }>;
  /** `true` clears the file's issues; an outcome ends its row with a reason. */
  type Handler<K extends Action["kind"]> = (
    action: Of<K>,
    rel: string,
    full: string,
    /** For an upload: its bytes are sent, so another transfer may start. */
    sent: () => void,
  ) => Promise<true | Outcome | void>;
  // One handler per action, each with its own checks before it touches a file.
  const handlers: { [K in Action["kind"]]: Handler<K> } = {
    "move-local": async (action, rel, full) => {
      const target = localPath(pair.localPath, action.to);
      if (await statLocal(pair.localPath, action.to)) return;
      await rename(full, target);
      store.moveBaseTree(pair.id, action.from, action.to);
      const moved = await statLocal(pair.localPath, action.to);
      const previous = store
        .baseEntries(pair.id)
        .find((entry) => entry.rel === action.to);
      if (moved && previous) {
        putBase(action.to, moved, action.remote, previous.checksum);
        return true;
      }
    },
    // A move and a rename are separate server calls.
    // fallow-ignore-next-line complexity
    "move-remote": async (action) => {
      const current = tree.items.get(action.base.remoteId);
      if (!current) return;
      const parentId = remoteIdAt(parentRel(action.to));
      if (!parentId) return;
      const name = baseName(action.to);
      let item = current;
      const isFile = current.type === "file";
      if (current.parentId !== parentId) {
        const result = isFile
          ? (await api.moveFile(item.id, item.rev, parentId)).file
          : (await api.moveFolder(item.id, item.rev, parentId)).folder;
        item = isFile
          ? remoteFromUpload(result as never, item.checksum)
          : remoteFromFolder(result as never);
        tree.set(item);
      }
      if (current.name !== name) {
        const result = isFile
          ? (await api.renameFile(item.id, item.rev, name)).file
          : (await api.renameFolder(item.id, item.rev, name)).folder;
        item = isFile
          ? remoteFromUpload(result as never, item.checksum)
          : remoteFromFolder(result as never);
        tree.set(item);
      }
      store.moveBaseTree(pair.id, action.from, action.to);
      putBase(action.to, action.local, item, action.base.checksum);
      return true;
    },
    mkdir: async (action, rel, full) => {
      await mkdir(full, { recursive: true });
      const made = await statLocal(pair.localPath, rel);
      folderIds.set(pathKey(rel), action.remote.id);
      if (made) {
        putBase(rel, made, action.remote, null);
        return true;
      }
    },
    "create-remote-folder": async (action, rel) => {
      const parentId = remoteIdAt(parentRel(rel));
      if (!parentId) return;
      const { folder } = await api.createFolder(parentId, baseName(rel));
      const item = remoteFromFolder(folder);
      tree.set(item);
      folderIds.set(pathKey(rel), item.id);
      putBase(rel, action.local, item, null);
      return true;
    },
    link: async (action, rel) => {
      putBase(rel, action.local, action.remote, action.remote.checksum);
      // The restored drive has the same file under another id.
      if (store.leftOpen(pair.id).includes(rel))
        stayOpen(rel, action.remote.id);
      return true;
    },
    forget: async (_action, rel) => {
      store.deleteBase(pair.id, rel);
      return true;
    },
    close: async (action, rel) => {
      // Back since the scan, as some apps save: still open.
      if (await statLocal(pair.localPath, rel)) return;
      store.closeOpened(pair.id, rel, action.remoteId);
      return true;
    },
    "conflict-copy": async (action, rel, full) => {
      const now = await statLocal(pair.localPath, rel);
      if (!now || !sameStat(now, action.local)) return;
      if (action.unverified) {
        const { remote } = action.unverified;
        const { temp, checksum } = await downloadToTemp({
          api,
          fileId: remote.id,
          target: full,
          checksum: null,
          size: remote.size,
          modifiedAt: null,
          throttle: ctx.downloads,
          signal: transfers,
          onBytes: () => {},
        });
        await rm(temp, { force: true });
        if (checksum === action.unverified.checksum) {
          putBase(rel, now, remote, checksum);
          return true;
        }
      }
      const scan = await scanLocal(pair.localPath, () => false);
      const taken = new Set(
        [...scan.entries, ...scan.excluded].map((entry) => pathKey(entry.rel)),
      );
      const copyRel = conflictCopyName(
        rel,
        ctx.deviceName,
        new Date(),
        (candidate) => taken.has(pathKey(candidate)),
      );
      await rename(full, localPath(pair.localPath, copyRel));
      if (action.localOnly) {
        ctx.notify(
          "Your version was kept",
          `${baseName(rel)} here doesn't match the server, and this folder only downloads. Your version is now ${baseName(copyRel)}, on this computer only.`,
        );
      } else if (action.local.type === "file") {
        store.addConflict(pair.id, rel, copyRel);
        ctx.notify(
          "Sync conflict",
          `${baseName(rel)} changed here and on the server. Both versions were kept.`,
        );
      }
      return true;
    },
    // Each check guards the file being replaced.
    // fallow-ignore-next-line complexity
    download: async (action, rel, full) => {
      const { remote } = action;
      const free = await freeBytes(path.dirname(full)).catch(() => null);
      if (free !== null && free - (remote.size ?? 0) < ctx.minFreeBytes) {
        issue(
          rel,
          "disk-full",
          "This computer is almost out of space, so downloads are paused.",
        );
        return;
      }
      await mkdir(path.dirname(full), { recursive: true });
      const activity: Activity = {
        pairId: pair.id,
        rel,
        direction: "down",
        state: "active",
        bytes: remote.size ?? 0,
        doneBytes: 0,
        at: Date.now(),
      };
      const finish = track(activity);
      const { temp, checksum } = await downloadToTemp({
        api,
        fileId: remote.id,
        target: full,
        checksum: remote.checksum,
        size: remote.size,
        modifiedAt: remote.modifiedAt,
        throttle: ctx.downloads,
        signal: transfers,
        onBytes: (bytes) => {
          activity.doneBytes += bytes;
          ctx.activity(activity);
        },
      });
      // The local file must still be what the plan saw, or nothing.
      const now = await statLocal(pair.localPath, rel);
      if (action.expect ? !now || !sameStat(now, action.expect) : now) {
        await rm(temp, { force: true });
        return changedHere;
      }
      await moveIntoPlace(temp, full);
      const written = await statLocal(pair.localPath, rel);
      if (!written) return changedHere;
      putBase(rel, written, remote, checksum);
      finish();
    },
    upload: async (action, rel, full, sent) => {
      const { local } = action;
      if (settling(local)) return;
      const parentId = remoteIdAt(parentRel(rel));
      if (!parentId) return;
      const now = await statLocal(pair.localPath, rel);
      if (!now || !sameStat(now, local)) return;
      const activity: Activity = {
        pairId: pair.id,
        rel,
        direction: "up",
        state: "active",
        bytes: local.size,
        doneBytes: 0,
        at: Date.now(),
      };
      const finish = track(activity);
      const { file, checksum } = await uploadFile({
        api,
        store,
        pairId: pair.id,
        rel,
        file: full,
        folderId: parentId,
        name: baseName(rel),
        size: local.size,
        mtimeMs: local.mtimeMs,
        ino: local.ino,
        replace: action.replace
          ? { id: action.replace.remoteId, rev: action.replace.rev }
          : null,
        throttle: ctx.uploads,
        meter: ctx.uploadMeter,
        batch: batches.get(action),
        signal: transfers,
        onBytes: (bytes) => {
          activity.doneBytes += bytes;
          ctx.activity(activity);
        },
        onSent: () => {
          activity.checking = true;
          ctx.activity(activity);
          sent();
        },
      });
      const item = remoteFromUpload(file, checksum);
      tree.set(item);
      putBase(rel, local, item, checksum);
      // A conflict copy, or an edit the server had deleted, is a new file
      // that stays open like the one it came from.
      if (pair.opened && !action.replace) stayOpen(rel, item.id);
      finish();
    },
    "keep-mine": async (action, rel, full, sent) => {
      const { local, remote } = action;
      if (settling(local)) return;
      const parentId = remote.parentId ?? remoteIdAt(parentRel(rel));
      if (!parentId) return;
      const copyName = baseName(
        conflictCopyName(rel, ctx.deviceName, new Date(), () => false),
      );
      const { file: copy, checksum } = await uploadFile({
        api,
        store,
        pairId: pair.id,
        rel,
        file: full,
        folderId: parentId,
        name: copyName,
        size: local.size,
        mtimeMs: local.mtimeMs,
        ino: local.ino,
        replace: null,
        throttle: ctx.uploads,
        meter: ctx.uploadMeter,
        signal: transfers,
        onBytes: () => {},
        onSent: sent,
      });
      const result = await api.keepMine(remote.id, remote.rev, copy.id);
      tree.removeSubtree(copy.id);
      const item = remoteFromUpload(result.file as never, checksum);
      tree.set(item);
      putBase(rel, local, item, checksum);
      return true;
    },
    "trash-local": async (action, rel, full) => {
      const now = await statLocal(pair.localPath, rel);
      if (!now) {
        store.deleteBaseTree(pair.id, rel);
        return true;
      }
      if (now.type === "file" && !sameStat(now, action.local)) return;
      try {
        await ctx.trash(full);
      } catch (error) {
        // A disk without a trash, or a file in use: the others still sync.
        ctx.log(`moving ${rel} to the trash`, error);
        const reason = "Couldn't move it to the trash.";
        issue(rel, "error", reason);
        return { state: "failed", reason };
      }
      store.deleteBaseTree(pair.id, rel);
      return true;
    },
    "trash-remote": async (action, rel) => {
      const { remote } = action;
      // Back since the scan: not a delete after all.
      if (await statLocal(pair.localPath, rel)) return;
      if (remote.type === "file") await api.trashFile(remote.id, remote.rev);
      else await api.trashFolder(remote.id, remote.rev);
      tree.removeSubtree(remote.id);
      store.deleteBaseTree(pair.id, rel);
      return true;
    },
  };

  /**
   * Shows a transfer as active; the returned call marks it done. Leaving
   * without that call, by an error or a changed file, marks it failed.
   */
  let open: Activity[] = [];
  const track = (activity: Activity) => {
    open.push(activity);
    ctx.activity(activity);
    return () => {
      open = open.filter((each) => each !== activity);
      resolved(activity.rel);
      ctx.activity({ ...activity, state: "done", at: Date.now() });
    };
  };

  const lanesOf = (actions: Action[]) =>
    transferLanes(actions, ctx.filesAtOnce, (rel) => sendAlone.has(keyOf(rel)));

  // Running totals: summing the queue again for every action that starts is
  // quadratic: 100,000 queued files froze the engine for most of a minute.
  let queued = new Set<Action>();
  let waiting: Waiting = { files: 0, bytes: 0, uploadBytes: 0 };
  // Each lane in the order it starts files, then every transfer biggest first.
  let lists: Action[][] = [];
  const queue = (actions: Action[]) => {
    // A skip that came in while this round scanned is already in force.
    queued = new Set(
      actions.filter(
        (action) =>
          transferSize(action) !== null &&
          !pathsOf(action).some((rel) => isLeftOut(rel)),
      ),
    );
    waiting = { files: queued.size, bytes: 0, uploadBytes: 0 };
    for (const action of queued) {
      waiting.bytes += transferSize(action) ?? 0;
      waiting.uploadBytes += uploadSize(action) ?? 0;
    }
    lists = [
      ...lanesOf([...queued]).map((lane) => lane.items.flat()),
      [...queued].sort(
        (a, b) => (transferSize(b) ?? 0) - (transferSize(a) ?? 0),
      ),
    ];
    ctx.waiting(waiting);
  };
  const unqueue = (action: Action) => {
    if (!queued.delete(action)) return false;
    waiting = {
      files: waiting.files - 1,
      bytes: waiting.bytes - (transferSize(action) ?? 0),
      uploadBytes: waiting.uploadBytes - (uploadSize(action) ?? 0),
    };
    return true;
  };

  const waitingFile = (action: Action): WaitingFile => ({
    pairId: pair.id,
    rel: pathsOf(action)[0]!,
    direction: action.kind === "download" ? "down" : "up",
    bytes: transferSize(action) ?? 0,
  });
  /** Up to LISTED files from `lists[index]` that are still waiting, in order. */
  const stillWaiting = (index: number) => {
    const taken: Action[] = [];
    let gaps = 0;
    // Before the first plan there are no lists.
    for (const action of lists[index] ?? []) {
      if (taken.length === LISTED) break;
      if (queued.has(action)) taken.push(action);
      else gaps += 1;
    }
    // Started and skipped files leave gaps anywhere in a list. Dropping them
    // once a read steps over many keeps every read near LISTED steps.
    if (gaps > LISTED) {
      lists[index] = lists[index]!.filter((action) => queued.has(action));
    }
    return taken;
  };
  // The lanes run side by side, so the next to start take turns between them.
  const nextUp = () => {
    const heads = lists.slice(0, -1).map((_, index) => stillWaiting(index));
    const next: Action[] = [];
    for (let at = 0; next.length < LISTED; at += 1) {
      const turn = heads.filter((head) => at < head.length);
      if (turn.length === 0) break;
      for (const head of turn) if (next.length < LISTED) next.push(head[at]!);
    }
    return next;
  };

  let leftOut = leftOutOf(pair);
  /** Whether `rel` or a folder holding it is left out. */
  const isLeftOut = (rel: string, rules = leftOut) => {
    for (let at = rel; at; at = parentRel(at)) if (rules.local(at)) return true;
    return false;
  };
  const working = new Set<Action>();
  ctx.attach({
    waitingFiles: () => ({
      next: nextUp().map(waitingFile),
      biggest: stillWaiting(lists.length - 1).map(waitingFile),
    }),
    skip: (next) => {
      const rules = leftOutOf(next);
      const busy = (action: Action) =>
        pathsOf(action).some((rel) => isLeftOut(rel, rules));
      if ([...working].some(busy)) return false;
      leftOut = rules;
      for (const action of queued) if (busy(action)) unqueue(action);
      ctx.waiting(waiting);
      return true;
    },
  });

  const run = async (action: Action, sent = () => {}) => {
    if (unqueue(action)) ctx.waiting(waiting);
    const rel = "rel" in action ? action.rel : action.from;
    // Skipped while the pass runs: left alone, as the next scan will.
    if (
      !ctx.current() ||
      waits(action) ||
      pathsOf(action).some((each) => isLeftOut(each))
    )
      return;
    working.add(action);
    let ended: Outcome = { state: "failed" };
    try {
      const handler = handlers[action.kind] as Handler<Action["kind"]>;
      const result = await handler(
        action as never,
        rel,
        localPath(pair.localPath, rel),
        sent,
      );
      if (result === true) resolved(rel);
      else if (result) ended = result;
    } catch (error) {
      // A pause ends running transfers; they start again on resume.
      if (ctx.signal.aborted) ended = paused;
      else {
        // tolerate() rethrows what it does not expect; the row still says why.
        ended = { state: "failed", reason: unexpected(error) };
        ended = tolerate(error, rel, uploadSize(action));
      }
    } finally {
      working.delete(action);
      for (const activity of open.filter((each) => each.rel === rel)) {
        ctx.activity({ ...activity, ...ended, at: Date.now() });
      }
      open = open.filter((each) => each.rel !== rel);
    }
  };

  /** Each file keeps its own row and outcome; a group shares one request. */
  const batches = new Map<Action, SmallBatch>();
  const runGroup = async (group: Action[], sent: () => void) => {
    if (group.length === 1) return run(group[0]!, sent);
    const batch = new SmallBatch(api, group.length);
    const ran = await Promise.allSettled(
      group.map((action) => {
        batches.set(action, batch);
        return run(action, sent).finally(() => {
          batches.delete(action);
          batch.leave("rel" in action ? action.rel : action.from);
        });
      }),
    );
    const failed = ran.find((each) => each.status === "rejected");
    if (failed) throw failed.reason;
  };

  const checksumOf = async (entry: LocalFile) => {
    const cached = hashes.get(keyOf(entry.rel));
    if (cached && sameStat(cached.entry, entry)) return cached.checksum;
    const checksum = await hashFile(localPath(pair.localPath, entry.rel));
    hashes.set(keyOf(entry.rel), { entry, checksum });
    return checksum;
  };

  const allowEmptied = store.getMeta(`allow-emptied:${pair.id}`) === "1";
  let previousPlan = "";
  let retrySoon = false;
  // Files that could not be read for hashing sit out the rest of the pass.
  const unhashable: Excluded[] = [];
  for (let round = 0; round < MAX_ROUNDS && ctx.current(); round += 1) {
    // One set of rules per round, so the scan and the server side agree.
    const rules = pair.opened ? rulesOf(pair, tree, store) : leftOut;
    let scan;
    try {
      scan = await scanLocal(pair.localPath, ctx.ignore, rules.local, (name) =>
        serverNameReason(name, ctx.windowsNamesOnly),
      );
    } catch (error) {
      ctx.scanned(null);
      if (typeof (error as NodeJS.ErrnoException).syscall !== "string") {
        throw error;
      }
      issue("", "error", diskMessage(error as NodeJS.ErrnoException), "scan");
      return { issues, hold: null, pullAgain, retrySoon: true };
    }
    const local: LocalFile[] = scan.entries.map((entry) => {
      const cached = hashes.get(keyOf(entry.rel));
      return cached && sameStat(cached.entry, entry)
        ? { ...entry, checksum: cached.checksum }
        : entry;
    });
    const { items, skipped, ignored } = tree.scope(
      pair.remoteFolderId,
      ctx.ignore,
      rules.remote,
    );
    ctx.scanned(scan);
    folderIds = new Map(
      items
        .filter((each) => each.item.type === "folder")
        .map((each) => [pathKey(each.rel), each.item.id]),
    );
    const result = plan({
      pairId: pair.id,
      mode: pair.mode,
      local,
      remote: items,
      skipped,
      excluded: [
        ...scan.excluded.map((each) => ({ side: "local" as const, ...each })),
        ...keptFromLocked(store, pair, scan.entries, items),
        ...ignored.map((each) => ({
          side: "remote" as const,
          rel: each.rel,
          remoteId: each.item.id,
        })),
        ...unhashable,
      ],
      base: withCurrentIds(store, pair.id, scan.entries),
      allowEmptied,
      opened: pair.opened,
      keepsVersions: ctx.keepsVersions,
    });
    if (round === 0) {
      issues.push(...result.issues);
      for (const each of scan.excluded) {
        if (each.reason) {
          issue(each.rel, each.link ? "link" : "error", each.reason, "scan");
        }
      }
    }
    if (result.hold) {
      return { issues, hold: result.hold, pullAgain, retrySoon };
    }
    for (const entry of result.needsHash) {
      try {
        await checksumOf(entry);
      } catch (error) {
        tolerate(error, entry.rel);
        unhashable.push({ side: "local", rel: entry.rel });
        retrySoon = true;
      }
    }
    // Uploads the server has no room for wait for the next pass, not a quick retry.
    const actions = result.actions.filter((action) => !waits(action));
    if (actions.length < result.actions.length && ctx.full.message) {
      serverFullIssue(ctx.full.message);
    }
    if (actions.length === 0) {
      if (result.needsHash.length === 0) break;
      continue;
    }
    // The same plan twice means the rest is waiting on something.
    const signature = JSON.stringify(
      actions.map((action) => [
        action.kind,
        "rel" in action ? action.rel : action.from,
      ]),
    );
    if (signature === previousPlan) {
      retrySoon = true;
      break;
    }
    previousPlan = signature;
    // Smallest uploads first, so a refusal for space holds back only bigger files.
    const sorted = [...actions].sort(
      (a, b) =>
        order[a.kind] - order[b.kind] ||
        (uploadSize(a) ?? 0) - (uploadSize(b) ?? 0),
    );
    queue(sorted);
    // Folders first, top-down; transfers in parallel; deletions last.
    for (const stage of [0, 1, 2, 3, 4, 5]) {
      const batch = sorted.filter((action) => order[action.kind] === stage);
      if (stage === 4)
        await pool(lanesOf(batch), runGroup, () => fatal.abort());
      else for (const action of batch) await run(action);
    }
    if (pullAgain) break;
    // The same files go again, each on its own, so it is not the same plan.
    if (splitGroup) previousPlan = "";
    splitGroup = false;
  }
  if (allowEmptied) store.setMeta(`allow-emptied:${pair.id}`, null);
  return { issues, hold: null, pullAgain, retrySoon };
};
