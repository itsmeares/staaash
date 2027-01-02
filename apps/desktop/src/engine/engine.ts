import { existsSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { link, lstat, rename, rm, rmdir } from "node:fs/promises";
import path from "node:path";

import type {
  Activity,
  ConflictChoice,
  EngineConfig,
  EngineEvent,
  EngineStatus,
  Issue,
  OpenAnswer,
  OpenFilesInfo,
  SizeReading,
  SyncPair,
} from "../shared/types";
import { clampFilesAtOnce } from "../shared/files-at-once";
import { OPEN_FILES_PAIR } from "../shared/types";
import { newer } from "../shared/version";
import type { Api } from "./api";
import {
  ApiError,
  AppTooOldError,
  SignedOutError,
  createApi,
  fetchVersion,
} from "./api";
import type { LocalEntry } from "./local";
import { localPath, sameStat, statLocal } from "./local";
import { folderSizes } from "./folder-sizes";
import { conflictCopyName, covered } from "./plan";
import type { SyncLog } from "./log";
import {
  TEMP_PREFIX,
  createIgnore,
  invalidNameReason,
  joinRel,
  parentRel,
  pathKey,
} from "./names";
import type { RunningPass, Waiting } from "./pair-sync";
import { relUnder, rulesOf, syncPair } from "./pair-sync";
import type { StorageChange } from "./remote";
import { RemoteTree, fromSnapshot } from "./remote";
import type { PendingUpload } from "./store";
import { Store } from "./store";
import { Throttle, UploadMeter } from "./transfer";

export type Watch = (dir: string, onChange: () => void) => Promise<() => void>;

export type EngineDeps = {
  emit: (event: EngineEvent) => void;
  trash: (file: string) => Promise<void>;
  watch: Watch;
  log: SyncLog;
};

const POLL_MS = 60_000;
const FULL_PASS_MS = 10 * 60_000;
const DEBOUNCE_MS = 1500;
const RETRY_SOON_MS = 5000;
/** The server says so when a backup was put back since the last change read. */
const wentBack = (error: ApiError) =>
  (error.body?.details as { restored?: boolean } | undefined)?.restored ===
  true;

/** An opened file's copy goes this long after it was last opened or saved. */
const KEEP_OPEN_MS = 7 * 24 * 60 * 60_000;

type Rules = ReturnType<typeof rulesOf>;

// The scan skips a path with an ignored name or under a left-out folder.
const leftOutPath = (rel: string, leftOut: Rules, ignore: string[]) => {
  const ignored = createIgnore(ignore);
  const names = rel.split("/");
  return names.some(
    (name, index) =>
      ignored(name) || leftOut.local(names.slice(0, index + 1).join("/")),
  );
};

/** Paths a pass hides on both sides because of the server folder there. */
const hiddenOnServer = (
  tree: RemoteTree,
  pair: SyncPair,
  ignore: string[],
  leftOut: Rules,
) => {
  const { skipped, ignored } = tree.scope(
    pair.remoteFolderId,
    createIgnore(ignore),
    leftOut.remote,
  );
  return new Set([...skipped, ...ignored].map((each) => pathKey(each.rel)));
};

/**
 * What is at `rel`, or null when nothing is there or a link is on the way:
 * the scan does not enter links, so nothing past one is ever sent.
 */
const entryAt = async (root: string, rel: string) => {
  const parts = rel.split("/");
  for (let depth = 1; depth <= parts.length; depth += 1) {
    const stats = await lstat(
      localPath(root, parts.slice(0, depth).join("/")),
    ).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (!stats || stats.isSymbolicLink()) return null;
    if (depth === parts.length) return stats;
  }
  return null;
};

const abandoned = async (
  upload: PendingUpload,
  pair: SyncPair | undefined,
  config: EngineConfig,
  hidden: (pair: SyncPair) => { paths: Set<string>; rules: Rules },
) => {
  if (!pair) return true;
  const { paths, rules } = hidden(pair);
  if (leftOutPath(upload.rel, rules, config.ignore)) return true;
  if (covered(pathKey(upload.rel), paths)) return true;
  // A folder that is missing as a whole may be an unplugged drive.
  if (!existsSync(pair.localPath)) return false;
  // Only a regular file can still be sent, as in the scan: a folder, link or
  // other special entry now at the path ends the upload.
  const now = await entryAt(pair.localPath, upload.rel);
  // The drive may have gone between the two checks.
  if (!now && !existsSync(pair.localPath)) return false;
  return !now?.isFile();
};

const sizeKey = (config: EngineConfig, pair: SyncPair) =>
  JSON.stringify([
    config.serverUrl,
    pair.localPath,
    pair.remoteFolderId,
    pair.skipFolders?.map(({ id }) => id) ?? [],
    pair.skipPaths ?? [],
    config.ignore,
  ]);

/** Whether `after` differs from `before` only by skipping more paths. */
const onlySkipsMore = (before: SyncPair, after: SyncPair) =>
  JSON.stringify({ ...before, skipPaths: null }) ===
    JSON.stringify({ ...after, skipPaths: null }) &&
  (before.skipPaths ?? []).every((rel) => after.skipPaths?.includes(rel));

/**
 * Keeps every pair in sync. One pass reads the server's change feed, then
 * brings each pair in line.
 *
 * Everything that touches synced files or the store runs one at a time, in
 * the order it was asked for: passes, conflict choices, emptied-folder
 * choices, forgetting removed pairs, and shutdown. Settings apply at once;
 * a running pass sees the change before its next action and stops early.
 */
export class SyncEngine {
  private config: EngineConfig | null = null;
  private readonly store: Store;
  private readonly tree: RemoteTree;
  private api: Api | null = null;
  private running = false;
  /** Planned transfers of the folder syncing now that have not started. */
  private waiting: Waiting = { files: 0, bytes: 0, uploadBytes: 0 };
  /** Folders later in this pass, whose work is not known yet. */
  private unchecked = 0;
  /** Bytes of transfers that finished this pass. */
  private movedBytes = 0;
  private stopped = false;
  private queue: Promise<unknown> = Promise.resolve();
  private readonly halt = new AbortController();
  /** The folder being synced now, and the way to end its transfers. */
  private syncing: {
    pair: SyncPair;
    ignore: string[];
    stop: AbortController;
    pass: RunningPass | null;
  } | null = null;
  private refusedPasses = 0;
  private passWaiting: Promise<void> | null = null;
  private timer: NodeJS.Timeout | null = null;
  private live: AbortController | null = null;
  private liveConnected = false;
  private unwatch: (() => void)[] = [];
  private issues: Issue[] = [];
  private activity: Activity[] = [];
  /** Why the last pass stopped; "offline" only if the server did not answer. */
  private failure: "offline" | "problem" | null = null;
  private needsReview = false;
  private signedOut = false;
  private lastSyncAt: number | null = null;
  private sizes: Record<
    string,
    { server: SizeReading | null; computer: SizeReading | null }
  > = {};
  private sizeKeys: Record<string, string> = {};
  private notified = new Set<string>();
  private readonly uploads = new Throttle(null);
  private readonly uploadMeter = new UploadMeter(() => this.emitStatus());
  private readonly downloads = new Throttle(null);

  /** `dataDir` holds the engine's database; it must exist. */
  constructor(
    private readonly deps: EngineDeps,
    dataDir: string,
  ) {
    this.store = new Store(path.join(dataDir, "sync.db"));
    this.tree = new RemoteTree(this.store, new Set());
  }

  // Only changed parts restart.
  // fallow-ignore-next-line complexity
  async configure(config: EngineConfig) {
    const previous = this.config;
    this.config = config;
    // A pass only replaces the issues of the pairs it syncs.
    this.issues = this.issues.filter((issue) =>
      config.pairs.some((pair) => pair.id === issue.pairId),
    );
    this.emitStatus();
    // Pausing, or changing the folder being synced, ends its running
    // transfers too. A big upload would otherwise carry on until it finished.
    // Skipping files that are not moving only takes them out of the line.
    const { syncing } = this;
    if (syncing && !this.current(syncing.pair, syncing.ignore)) {
      const now = config.pairs.find((pair) => pair.id === syncing.pair.id);
      if (now && onlySkipsMore(syncing.pair, now)) {
        // Set first: skip() reports the shorter line, which only counts
        // while the pass is current.
        const before = syncing.pair;
        syncing.pair = now;
        if (!syncing.pass?.skip(now)) syncing.pair = before;
      }
      if (!this.current(syncing.pair, syncing.ignore)) syncing.stop.abort();
    }
    this.uploads.limitKBps = config.uploadLimitKBps;
    this.downloads.limitKBps = config.downloadLimitKBps;
    this.tree.setRoots(
      new Set(config.pairs.map((pair) => pair.remoteFolderId)),
    );
    if (
      previous?.serverUrl !== config.serverUrl ||
      previous?.token !== config.token
    ) {
      this.api = createApi(
        config.serverUrl,
        config.token,
        this.halt.signal,
        this.deps.log,
      );
      this.signedOut = false;
      this.connectLive();
    }
    if (
      JSON.stringify(previous?.pairs.map((pair) => pair.localPath)) !==
      JSON.stringify(config.pairs.map((pair) => pair.localPath))
    ) {
      await this.watchPairs();
    }
    // Also after a restart, so a pair removed while stopped is forgotten.
    // Opened files' records go only with the account: the app leaves their
    // pair out while it moves their folder.
    const kept = [...config.pairs.map((pair) => pair.id), OPEN_FILES_PAIR];
    await this.exclusive(() => {
      if (this.config !== config) return;
      this.store.forgetPairsExcept(kept);
      // Left out, its part of the tree stops following the server: it comes
      // back with a fresh snapshot.
      if (!config.pairs.some((pair) => pair.id === OPEN_FILES_PAIR))
        this.store.setMeta(`ready:${OPEN_FILES_PAIR}`, null);
      const sizes: Record<
        string,
        { server: SizeReading | null; computer: SizeReading | null }
      > = {};
      const keys: Record<string, string> = {};
      for (const pair of config.pairs) {
        const key = sizeKey(config, pair);
        keys[pair.id] = key;
        const reading =
          this.sizeKeys[pair.id] === key
            ? this.sizes[pair.id]
            : this.savedSizes(pair.id, key);
        if (reading) sizes[pair.id] = reading;
      }
      this.sizes = sizes;
      this.sizeKeys = keys;
    });
    this.request();
  }

  private savedSizes(pairId: string, key: string) {
    try {
      const saved = JSON.parse(this.store.getMeta(`sizes:${pairId}`) ?? "null");
      return saved?.key === key ? saved.readings : undefined;
    } catch {
      // An unreadable display cache does not affect sync.
      return undefined;
    }
  }

  /** Runs `work` after everything asked for before it has finished. */
  private exclusive<T>(work: () => T | Promise<T>): Promise<T> {
    const run = this.queue.then(() => {
      if (this.stopped) throw new Error("The sync engine stopped.");
      return work();
    });
    this.queue = run.catch(() => {});
    return run;
  }

  resolvePair(pairId: string, choice: "download-again" | "apply") {
    return this.exclusive(() => {
      if (choice === "apply") {
        this.store.setMeta(`allow-emptied:${pairId}`, "1");
      }
      // Forgetting the base turns the emptied side into "never synced", so
      // the other side fills it again without deleting anything.
      else this.store.clearPair(pairId);
      this.request();
    });
  }

  resolveConflict(id: number, choice: ConflictChoice) {
    return this.exclusive(() => this.applyConflictChoice(id, choice));
  }

  // Keep-server and keep-mine need different lookups.
  // fallow-ignore-next-line complexity
  private async applyConflictChoice(id: number, choice: ConflictChoice) {
    const { api, config } = this;
    const conflict = this.store.conflicts().find((each) => each.id === id);
    const pair = config?.pairs.find((each) => each.id === conflict?.pairId);
    if (!api || !conflict || !pair) return;
    if (choice === "keep-server") {
      const copy = localPath(pair.localPath, conflict.copyRel);
      if (existsSync(copy)) await this.deps.trash(copy);
    } else {
      const base = this.store.baseEntries(pair.id);
      const copy = base.find((entry) => entry.rel === conflict.copyRel);
      const original = this.tree
        .scope(pair.remoteFolderId)
        .items.find((each) => each.rel === conflict.rel);
      if (!copy || !original) {
        this.deps.emit({
          type: "notify",
          title: "Not ready yet",
          body: "Your version is still uploading. Try again in a moment.",
        });
        return;
      }
      await api.keepMine(original.item.id, original.item.rev, copy.remoteId);
    }
    this.store.deleteConflict(id);
    this.request();
  }

  /**
   * Syncs a file opened from the web drive, and answers with the copy to
   * open. A two-way folder that holds the file comes first, then an
   * upload-only one while its copy matches the drive, then the open files
   * folder. One file never syncs through two folders this way.
   */
  open(fileId: string): Promise<OpenAnswer> {
    return this.exclusive(async () => {
      const { config } = this;
      const opened = config?.pairs.find((pair) => pair.opened);
      if (!config || !opened) return { error: "Sign in to Staaash first." };
      if (config.paused)
        return {
          error: "Sync is paused. Resume it, then open the file again.",
        };
      try {
        await this.pull();
      } catch (error) {
        if (error instanceof SignedOutError) this.signOut();
        else await this.recordFailure("opening a file", error);
        return { error: "Couldn't reach your Staaash server. Try again." };
      }
      if (!this.tree.has(fileId))
        return { error: "It's no longer in your drive." };
      const ignore = createIgnore(config.ignore);
      const holds = (mode: SyncPair["mode"]) =>
        config.pairs.find(
          (pair) =>
            !pair.opened &&
            pair.mode === mode &&
            this.syncs(pair, fileId, ignore),
        );
      const holder = holds("two-way") ?? holds("upload");
      let pair = opened;
      if (holder) {
        await this.pass(holder);
        if (holder.mode === "two-way" || (await this.copyOf(holder, fileId)))
          pair = holder;
      }
      if (pair === opened) {
        this.store.markOpened(fileId, Date.now());
        await this.pass(opened);
      }
      const copy = await this.copyOf(pair, fileId);
      return copy
        ? { path: copy }
        : {
            error: `It couldn't sync to ${pair.localPath}. Activity in Staaash says why.`,
          };
    });
  }

  /** Whether `pair` syncs this server file, by the rules a pass uses. */
  private syncs(
    pair: SyncPair,
    fileId: string,
    ignore: (name: string) => boolean,
  ) {
    const rel = relUnder(this.tree, pair.remoteFolderId, fileId);
    if (!rel) return false;
    const rules = rulesOf(pair, this.tree, this.store);
    let item = this.tree.items.get(fileId);
    for (let at = rel; item && at; at = parentRel(at)) {
      if (ignore(item.name) || invalidNameReason(item.name)) return false;
      if (rules.remote(item.id, at)) return false;
      item = this.tree.items.get(item.parentId ?? "");
    }
    return true;
  }

  /** The synced copy of a file; in an upload-only folder, only one that matches the drive. */
  private async copyOf(pair: SyncPair, fileId: string) {
    const base = this.store.fileBase(pair.id, fileId);
    const item = this.tree.items.get(fileId);
    if (!base || !item) return null;
    // Not one behind a link, which the scan never follows.
    const here = await entryAt(pair.localPath, base.rel).catch(() => null);
    if (!here?.isFile()) return null;
    if (pair.mode === "upload") {
      const now = await statLocal(pair.localPath, base.rel);
      if (!now || !sameStat(now, base) || base.checksum !== item.checksum)
        return null;
    }
    return localPath(pair.localPath, base.rel);
  }

  /**
   * Closes opened files last opened or saved before `before`. Their copies
   * go to the computer's trash. A copy with changes the server doesn't have
   * yet stays open. Answers with how many files are still open, conflict
   * copies on their way up included.
   */
  closeOpened(before: number) {
    return this.exclusive(async () => {
      const pair = this.config?.pairs.find((each) => each.opened);
      if (pair) await this.closeStale(pair, before);
      return (
        this.store.openedFiles().length +
        this.store
          .conflicts()
          .filter((conflict) => conflict.pairId === OPEN_FILES_PAIR).length
      );
    });
  }

  // Each step guards a copy that may hold changes.
  // fallow-ignore-next-line complexity
  private async closeStale(pair: SyncPair, before: number) {
    for (const { fileId, usedAt } of this.store.openedFiles()) {
      if (this.stopped) return;
      const base = this.store.fileBase(pair.id, fileId);
      const rel =
        base?.rel ?? relUnder(this.tree, pair.remoteFolderId, fileId) ?? "";
      let here;
      try {
        here = rel ? await statLocal(pair.localPath, rel) : null;
      } catch (error) {
        this.deps.log(`checking the opened file ${rel}`, error);
        continue;
      }
      // Sync never saw this copy match the server, or it changed since.
      if (here && (!base || !sameStat(here, base))) continue;
      if (Math.max(usedAt, here?.mtimeMs ?? 0) >= before) continue;
      if (here && !(await this.trashUnchanged(pair, rel, here))) continue;
      this.store.closeOpened(pair.id, rel, fileId);
      for (let at = parentRel(rel); at; at = parentRel(at)) {
        // Only an empty folder goes; one with anything inside stops here.
        if (
          !(await rmdir(localPath(pair.localPath, at)).then(
            () => true,
            () => false,
          ))
        )
          break;
        this.store.deleteBase(pair.id, at);
      }
    }
  }

  /**
   * Moves the copy aside first and checks it there, so a save that lands
   * after the check above is never what goes to the trash.
   */
  private async trashUnchanged(pair: SyncPair, rel: string, seen: LocalEntry) {
    const full = localPath(pair.localPath, rel);
    const asideRel = joinRel(parentRel(rel), `${TEMP_PREFIX}${randomUUID()}`);
    const aside = localPath(pair.localPath, asideRel);
    try {
      await rename(full, aside);
    } catch (error) {
      // Such as a copy still open in another app on Windows.
      this.deps.log(`closing the opened file ${rel}`, error);
      return false;
    }
    try {
      const moved = await statLocal(pair.localPath, asideRel);
      if (moved && sameStat(moved, seen)) {
        await this.deps.trash(aside);
        // A save that made a new file meanwhile keeps the copy open.
        return !existsSync(full);
      }
    } catch (error) {
      this.deps.log(`closing the opened file ${rel}`, error);
    }
    // Saved meanwhile, or the trash failed: back in place, or beside it
    // under a conflict name when a new save took the place.
    try {
      await link(aside, full).catch(async () => {
        const copyRel = conflictCopyName(
          rel,
          this.config?.deviceName ?? "",
          new Date(),
          (each) => existsSync(localPath(pair.localPath, each)),
        );
        await rename(aside, localPath(pair.localPath, copyRel));
        // Recorded, so it syncs like any other conflict copy.
        this.store.addConflict(pair.id, rel, copyRel);
      });
      await rm(aside, { force: true });
    } catch (error) {
      this.deps.log(`putting back the opened file ${rel}`, error);
    }
    return false;
  }

  /** How many opened files have copies here, and how many hold unsent changes. */
  async openedInfo(): Promise<OpenFilesInfo> {
    const pair = this.config?.pairs.find((each) => each.opened);
    const info = {
      folder: pair?.localPath ?? "",
      files: 0,
      bytes: 0,
      unsent: 0,
    };
    if (!pair || this.stopped) return info;
    for (const { fileId } of this.store.openedFiles()) {
      const base = this.store.fileBase(pair.id, fileId);
      const rel = base?.rel ?? relUnder(this.tree, pair.remoteFolderId, fileId);
      const here =
        rel && (await statLocal(pair.localPath, rel).catch(() => null));
      if (!here) continue;
      info.files += 1;
      info.bytes += here.size;
      if (!base || !sameStat(here, base)) info.unsent += 1;
    }
    return info;
  }

  /** Runs a pass soon; repeated requests fold into one. */
  request(delay = 0) {
    if (this.stopped) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.syncNow();
    }, delay);
  }

  private stopping: Promise<void> | null = null;

  /**
   * Ends every loop and closes the store once the work in flight is done. A
   * running pass stops before its next action. Before a sign-out, also
   * cancels unfinished uploads: the server counts them against the
   * person's upload limit until they expire.
   */
  stop({ cancelUploads = false } = {}) {
    this.stopping ??= this.shutDown(cancelUploads);
    return this.stopping;
  }

  private async shutDown(cancelUploads: boolean) {
    const closed = this.queue.then(async () => {
      const { config } = this;
      if (cancelUploads && config) {
        // The engine's own API is aborted by now; this one is not.
        const api = createApi(config.serverUrl, config.token);
        for (const upload of this.store.pendingUploads()) {
          await api
            .cancelUpload(upload.sessionId)
            .catch((error) =>
              this.deps.log(`cancelling the upload of ${upload.rel}`, error),
            );
        }
      }
      this.store.close();
    });
    this.queue = closed;
    this.stopped = true;
    this.halt.abort();
    if (this.timer) clearTimeout(this.timer);
    if (this.emitPending) clearTimeout(this.emitPending);
    this.live?.abort();
    for (const stop of this.unwatch) stop();
    await closed;
  }

  private async watchPairs() {
    for (const stop of this.unwatch) stop();
    this.unwatch = [];
    for (const pair of this.config?.pairs ?? []) {
      try {
        this.unwatch.push(
          await this.deps.watch(pair.localPath, () =>
            this.request(DEBOUNCE_MS),
          ),
        );
      } catch {
        // A missing folder is reported by the pass; the periodic pass retries.
      }
    }
  }

  /** Reconnects with backoff until stopped or signed out. */
  private connectLive() {
    this.live?.abort();
    const controller = new AbortController();
    this.live = controller;
    const loop = async () => {
      for (let attempt = 0; !controller.signal.aborted; attempt += 1) {
        try {
          await this.api?.events(() => {
            this.liveConnected = true;
            attempt = 0;
            this.request(250);
          }, controller.signal);
        } catch (error) {
          if (error instanceof SignedOutError) return this.signOut();
          // A paused app runs no passes, so only this request hears it.
          if (error instanceof AppTooOldError)
            this.deps.emit({ type: "app-too-old" });
        }
        this.liveConnected = false;
        if (controller.signal.aborted) return;
        await new Promise((resolve) =>
          setTimeout(resolve, Math.min(2 ** attempt, 60) * 1000),
        );
      }
    };
    void loop();
  }

  private signOut() {
    if (this.signedOut) return;
    this.signedOut = true;
    this.live?.abort();
    this.deps.emit({ type: "signed-out" });
    this.emitStatus();
  }

  /** Reads the change feed up to now; a pair seen for the first time starts from a snapshot. */
  // Snapshot, page, 410 restart and revealed folders are one read of the feed.
  // fallow-ignore-next-line complexity
  private async pull() {
    const { api, config } = this;
    if (!api || !config) return;
    const snapshot = async (folderId: string) => {
      const items = [];
      let cursor: string | null = null;
      let changeCursor: string | null = null;
      do {
        const page = await api.snapshot(folderId, cursor);
        changeCursor ??= page.changeCursor;
        items.push(...page.items.map(fromSnapshot));
        cursor = page.next;
      } while (cursor);
      return { items, changeCursor: changeCursor ?? "0" };
    };
    const lowerCursor = (value: string) => {
      const current = this.store.getMeta("cursor");
      if (current === null || BigInt(value) < BigInt(current)) {
        this.store.setMeta("cursor", value);
      }
    };
    // A new snapshot leaves out what went into Locked while the feed was out
    // of reach. A backup keeps those copies, as the feed's "locked" would say.
    const keepLockedAway = async (pairId: string) => {
      const missing = this.store
        .baseRemoteIds(pairId)
        .filter((id) => !this.tree.has(id));
      try {
        for (let start = 0; start < missing.length; start += 1000) {
          const { ids } = await api.lockedIds(
            missing.slice(start, start + 1000),
          );
          this.store.markLockedAway(ids);
        }
      } catch (error) {
        // A server from before Locked has nothing in it.
        if (!(error instanceof ApiError) || error.status !== 404) throw error;
      }
    };
    // After a restore, or before a first sync has finished, files here have no
    // record yet. Without one, a file that goes into Locked looks new and
    // would go up as an ordinary file.
    const keepUnrecordedAway = async (itemId: string) => {
      for (const pair of config.pairs) {
        const recorded = new Set(this.store.baseRemoteIds(pair.id));
        for (const id of this.tree.subtree(itemId)) {
          const item = this.tree.items.get(id);
          const rel = relUnder(this.tree, pair.remoteFolderId, id);
          if (!item || !rel || recorded.has(id)) continue;
          const here = await statLocal(pair.localPath, rel).catch(() => null);
          if (
            here?.type === item.type &&
            (item.type === "folder" || here.size === item.size)
          )
            this.store.putLockedAway(pair.id, here);
        }
      }
    };
    // Only opened files sync in the open files folder, each by its server id.
    const leftOpen = ({ id, opened, remoteFolderId }: SyncPair) =>
      (opened ? this.store.openedFiles() : []).flatMap(({ fileId }) => {
        const rel = this.store.fileBase(id, fileId)?.rel;
        return rel && relUnder(this.tree, remoteFolderId, fileId) !== rel
          ? [rel]
          : [];
      });
    const snapshotPair = async (pair: SyncPair) => {
      const { id: pairId, remoteFolderId: folderId } = pair;
      try {
        const result = await snapshot(folderId);
        this.tree.replaceUnder(folderId, result.items);
        await keepLockedAway(pairId);
        this.store.forgetBaseAfterRestore(pairId, leftOpen(pair));
        lowerCursor(result.changeCursor);
        this.store.setMeta(`ready:${pairId}`, "1");
        this.store.setMeta(`gone:${pairId}`, null);
      } catch (error) {
        if (!(error instanceof ApiError) || error.status !== 404) throw error;
        this.store.setMeta(`gone:${pairId}`, "1");
      }
    };

    for (const pair of config.pairs) {
      if (!this.store.getMeta(`ready:${pair.id}`)) {
        await snapshotPair(pair);
      }
    }
    const roots = new Map(
      config.pairs.map((pair) => [pair.remoteFolderId, pair.id]),
    );
    for (;;) {
      const after = this.store.getMeta("cursor") ?? "0";
      let page;
      try {
        page = await api.changes(after);
      } catch (error) {
        if (!(error instanceof ApiError) || error.status !== 410) throw error;
        // Too old, or the server was restored to an earlier point: start over.
        if (wentBack(error)) {
          // The app leaves the open files out while it moves their folder.
          this.store.startOver([
            ...config.pairs.map((pair) => pair.id),
            OPEN_FILES_PAIR,
          ]);
        }
        this.store.setMeta("cursor", null);
        this.tree.clear();
        for (const pair of config.pairs) {
          await snapshotPair(pair);
        }
        // Without a folder to read, asking again gets the same answer: the
        // next pass tries again.
        if (this.store.getMeta("cursor") === null) return;
        continue;
      }
      // Before the changes are applied: the tree still says where each item is.
      for (const change of page.changes as StorageChange[]) {
        if (change.kind === "deleted" && change.reason === "locked")
          await keepUnrecordedAway(change.itemId);
      }
      const reveal: string[] = [];
      // fallow-ignore-next-line complexity
      this.store.transaction(() => {
        for (const change of page.changes as StorageChange[]) {
          const pairId = roots.get(change.itemId);
          if (
            pairId &&
            (change.kind === "trashed" || change.kind === "deleted")
          ) {
            this.store.setMeta(`gone:${pairId}`, "1");
          } else if (pairId && this.store.getMeta(`gone:${pairId}`)) {
            // Back from the trash, or from Locked, which reads as a move.
            this.store.setMeta(`ready:${pairId}`, null);
          }
          if (change.kind === "deleted" && change.reason === "locked") {
            this.store.markLockedAway(this.tree.subtree(change.itemId));
          }
          const folder = this.tree.apply(change);
          if (folder) reveal.push(folder);
        }
      });
      for (const folderId of reveal) {
        try {
          this.tree.addUnder((await snapshot(folderId)).items);
        } catch (error) {
          // Gone again since; a later change says so.
          if (!(error instanceof ApiError) || error.status !== 404) throw error;
        }
      }
      for (const pair of config.pairs) {
        if (!this.store.getMeta(`ready:${pair.id}`)) {
          await snapshotPair(pair);
        }
      }
      this.store.setMeta("cursor", page.cursor);
      if (!page.hasMore) break;
    }
  }

  /**
   * Runs a full pass after the work already queued, and resolves when it has
   * finished. Calls while a pass waits to start share that pass.
   */
  syncNow() {
    this.passWaiting ??= this.exclusive(() => {
      this.passWaiting = null;
      return this.pass();
    }).catch(() => {});
    return this.passWaiting;
  }

  /**
   * Whether `pair` still syncs as it did when the pass started: same folder
   * and mode, and the same ignore rules, which decide what may be touched.
   */
  private current(pair: SyncPair, ignore: string[]) {
    const config = this.config;
    if (this.stopped || this.signedOut || !config || config.paused)
      return false;
    const now = config.pairs.find((each) => each.id === pair.id);
    return (
      JSON.stringify([now, config.ignore]) === JSON.stringify([pair, ignore])
    );
  }

  /**
   * Keeps the error, then asks the server: the error alone can't say whether
   * the server is down or something broke on this computer.
   */
  private async recordFailure(stage: string, error: unknown) {
    const { config } = this;
    this.deps.log(stage, error);
    const answers =
      config &&
      (await fetchVersion(config.serverUrl, this.halt.signal).then(
        () => true,
        // 502, 503 and 504 are a proxy or a busy server standing in for it.
        (failed: unknown) =>
          failed instanceof ApiError &&
          ![502, 503, 504].includes(failed.status),
      ));
    this.failure = answers ? "problem" : "offline";
    this.needsReview =
      error instanceof ApiError && error.code === "STORAGE_RECOVERY_REQUIRED";
  }

  // One pass: pull, then each pair, then the next wake-up.
  // fallow-ignore-next-line complexity
  private async pass(only?: SyncPair) {
    const { config } = this;
    if (!config || this.signedOut || this.stopped) return;
    if (config.paused) {
      this.emitStatus();
      return;
    }
    this.running = true;
    this.emitStatus();
    let retrySoon = false;
    let pullAgain = false;
    try {
      await this.pull();
      if (this.config !== config) return;
      // A folder that is back loses its warning now; the pass can take hours.
      for (const pair of config.pairs) {
        const serverBack = !this.store.getMeta(`gone:${pair.id}`);
        const computerBack = existsSync(pair.localPath);
        this.issues = this.issues.filter(
          (issue) =>
            issue.pairId !== pair.id ||
            !(
              (serverBack && issue.kind === "server-folder-gone") ||
              (computerBack && issue.kind === "folder-missing")
            ),
        );
      }
      // Asked every pass: a restarted server may store files on another disk.
      const { version, windowsNamesOnly = true } = await fetchVersion(
        config.serverUrl,
        this.halt.signal,
      );
      this.failure = null;
      const pairs = only ? [only] : config.pairs;
      for (const pair of pairs) {
        // Settings shows no size for the open files folder.
        if (pair.opened) continue;
        const prior = this.sizes[pair.id];
        const bytes =
          this.store.getMeta(`gone:${pair.id}`) ||
          !this.store.getMeta(`ready:${pair.id}`)
            ? null
            : folderSizes(this.tree, pair, createIgnore(config.ignore), null)
                .server;
        this.sizes[pair.id] = {
          server: bytes === null ? null : { bytes, at: Date.now() },
          computer: prior?.computer ?? null,
        };
      }
      const issues: Issue[] = [];
      const full = { size: Infinity, message: null as string | null };
      for (const [index, pair] of pairs.entries()) {
        if (this.config !== config) break;
        this.unchecked = pairs.length - index - 1;
        let result;
        const stop = new AbortController();
        const syncing = {
          pair,
          ignore: config.ignore,
          stop,
          pass: null as RunningPass | null,
        };
        this.syncing = syncing;
        // The pair can gain skipped paths while it syncs; see configure().
        const live = () =>
          this.syncing === syncing &&
          this.current(syncing.pair, syncing.ignore);
        try {
          result = await syncPair({
            api: this.api as Api,
            store: this.store,
            tree: this.tree,
            pair,
            deviceName: config.deviceName,
            ignore: createIgnore(config.ignore),
            windowsNamesOnly,
            keepsVersions: !newer("2.2.0", version),
            minFreeBytes: config.minFreeBytes,
            filesAtOnce: clampFilesAtOnce(config.filesAtOnce),
            uploads: this.uploads,
            uploadMeter: this.uploadMeter,
            downloads: this.downloads,
            trash: this.deps.trash,
            activity: (update) => this.track(update),
            waiting: (waiting) => {
              if (!live()) return;
              this.waiting = waiting;
              this.emitStatus();
            },
            attach: (pass) => {
              syncing.pass = pass;
            },
            scanned: (scan) => {
              if (!live() || pair.opened) return;
              const result = folderSizes(
                this.tree,
                syncing.pair,
                createIgnore(config.ignore),
                scan,
              );
              this.sizes[pair.id] = {
                server:
                  result.server === null ||
                  this.store.getMeta(`gone:${pair.id}`)
                    ? null
                    : { bytes: result.server, at: Date.now() },
                computer:
                  result.computer === null
                    ? null
                    : { bytes: result.computer, at: Date.now() },
              };
              this.emitStatus();
            },
            resolved: (rel) => {
              if (!live()) return;
              this.issues = this.issues.filter(
                (issue) =>
                  issue.pairId !== pair.id ||
                  issue.source !== "operation" ||
                  pathKey(issue.rel) !== pathKey(rel),
              );
              // A row left waiting or failed by an earlier try, such as a
              // file the server already had, is done now too.
              this.activity = this.activity.map((row) =>
                row.pairId === pair.id &&
                pathKey(row.rel) === pathKey(rel) &&
                (row.state === "waiting" || row.state === "failed")
                  ? { ...row, state: "done", reason: undefined, at: Date.now() }
                  : row,
              );
              this.emitStatus();
            },
            notify: (title, body) =>
              this.deps.emit({ type: "notify", title, body }),
            log: this.deps.log,
            current: () => this.current(syncing.pair, syncing.ignore),
            signal: AbortSignal.any([this.halt.signal, stop.signal]),
            full,
          });
        } catch (error) {
          if (
            error instanceof SignedOutError ||
            error instanceof AppTooOldError ||
            this.stopped
          )
            throw error;
          // Ended on purpose by a pause or a settings change: not a failure.
          if (stop.signal.aborted) continue;
          await this.recordFailure(`sync folder ${pair.id}`, error);
          // Other pairs need the server too; one broken pair doesn't stop them.
          if (this.failure === "offline") break;
          issues.push({
            pairId: pair.id,
            rel: "",
            source: "scan",
            kind: "error",
            message: "This folder couldn't sync.",
          });
          continue;
        } finally {
          this.syncing = null;
          this.waiting = { files: 0, bytes: 0, uploadBytes: 0 };
        }
        issues.push(...result.issues);
        if (result.hold) {
          issues.push({
            pairId: pair.id,
            rel: "",
            source: "scan",
            kind: "folder-emptied",
            message:
              result.hold.side === "local"
                ? `Every file in ${pair.localPath} is gone. Delete them on the server too?`
                : `Every file in ${pair.remoteLabel} is gone from the server. Delete them on this computer too?`,
          });
        }
        if (result.pullAgain) {
          pullAgain = true;
          this.sizes[pair.id] = { server: null, computer: null };
        }
        retrySoon ||= result.retrySoon;
        if (pair.opened && !result.pullAgain) {
          await this.closeStale(pair, Date.now() - KEEP_OPEN_MS);
        }
      }
      // The server's changes are read, so one broken folder doesn't hold back
      // the others' cleanup; each upload's own check keeps what it can't read.
      if (
        this.config === config &&
        !this.stopped &&
        this.failure !== "offline"
      ) {
        await this.cancelAbandonedUploads(config);
      }
      if (
        this.config === config &&
        !this.stopped &&
        !this.signedOut &&
        this.failure !== "offline"
      )
        this.issues = [
          ...this.issues.filter((issue) =>
            pairs.every((pair) => pair.id !== issue.pairId),
          ),
          ...issues,
        ];
      if (!this.failure) this.lastSyncAt = Date.now();
    } catch (error) {
      if (error instanceof SignedOutError) this.signOut();
      else if (error instanceof AppTooOldError)
        this.deps.emit({ type: "app-too-old" });
      else if (!this.stopped) {
        await this.recordFailure("reading server changes", error);
      }
    } finally {
      this.running = false;
      this.unchecked = 0;
      this.movedBytes = 0;
      if (this.config === config) {
        try {
          for (const pair of config.pairs) {
            this.store.setMeta(
              `sizes:${pair.id}`,
              JSON.stringify({
                key: sizeKey(config, pair),
                readings: this.sizes[pair.id] ?? {
                  server: null,
                  computer: null,
                },
              }),
            );
          }
        } catch (error) {
          this.deps.log("saving folder sizes", error);
        }
      }
    }
    this.notifyIssues();
    this.emitStatus();
    // A refusal that persists after the feed was read again must not spin.
    this.refusedPasses = pullAgain ? this.refusedPasses + 1 : 0;
    if (pullAgain) {
      this.request(
        this.refusedPasses <= 2
          ? 0
          : Math.min(POLL_MS, 1000 * 2 ** (this.refusedPasses - 2)),
      );
    } else {
      this.request(
        this.failure || !this.liveConnected
          ? POLL_MS
          : retrySoon
            ? RETRY_SOON_MS
            : FULL_PASS_MS,
      );
    }
  }

  /**
   * An upload whose folder no longer syncs, or whose file is gone, never
   * resumes, but its server session holds the space for a day.
   */
  private async cancelAbandonedUploads(config: EngineConfig) {
    const api = this.api;
    if (!api) return;
    const hidden = new Map<string, { paths: Set<string>; rules: Rules }>();
    const hiddenFor = (pair: SyncPair) => {
      let found = hidden.get(pair.id);
      if (!found) {
        const rules = rulesOf(pair, this.tree, this.store);
        const paths = hiddenOnServer(this.tree, pair, config.ignore, rules);
        found = { paths, rules };
        hidden.set(pair.id, found);
      }
      return found;
    };
    // New settings may need an upload this pass's settings left out.
    const stale = () => this.config !== config || this.stopped;
    for (const upload of this.store.pendingUploads()) {
      if (stale()) return;
      const pair = config.pairs.find((each) => each.id === upload.pairId);
      // One file that can't be checked waits for the next pass alone.
      const gone = await abandoned(upload, pair, config, hiddenFor).catch(
        (error: unknown) => {
          this.deps.log(`checking the upload of ${upload.rel}`, error);
          return false;
        },
      );
      if (gone && !stale() && (await this.cancelOnServer(api, upload))) {
        this.store.deleteUpload(upload.pairId, upload.rel);
      }
    }
  }

  private async cancelOnServer(api: Api, upload: PendingUpload) {
    try {
      await api.cancelUpload(upload.sessionId);
      return true;
    } catch (error) {
      if (error instanceof SignedOutError) throw error;
      // A 404 means the server has nothing left to cancel.
      if (error instanceof ApiError && error.status === 404) return true;
      this.deps.log(`cancelling the upload of ${upload.rel}`, error);
      return false;
    }
  }

  private track(update: Activity) {
    const index = this.activity.findIndex(
      (each) => each.pairId === update.pairId && each.rel === update.rel,
    );
    if (
      index !== -1 &&
      update.state === "active" &&
      this.activity[index]?.state === "active"
    ) {
      this.activity[index] = { ...update };
      this.emitStatus();
      return;
    }
    if (update.state !== "active" && this.activity[index]?.state === "active") {
      this.movedBytes +=
        update.state === "done" ? update.bytes : update.doneBytes;
    }
    if (index !== -1) this.activity.splice(index, 1);
    this.activity.unshift({ ...update });
    this.trimActivity();
    this.emitStatus();
  }

  private trimActivity() {
    if (this.activity.length <= 30) return;
    const oldestRecent = [...this.activity]
      .reverse()
      .findIndex((each) => each.state !== "active");
    if (oldestRecent !== -1)
      this.activity.splice(this.activity.length - 1 - oldestRecent, 1);
  }

  private notifyIssues() {
    const before = this.notified;
    // Only what is wrong now, so a problem that comes back is told again.
    this.notified = new Set();
    for (const issue of this.issues) {
      if (issue.kind === "error" || issue.kind === "link") continue;
      const key = `${issue.pairId}\0${issue.rel}\0${issue.kind}`;
      this.notified.add(key);
      if (before.has(key)) continue;
      this.deps.emit({
        type: "notify",
        title:
          issue.kind === "invalid-name" ? "Can't sync here" : "Sync needs you",
        body: issue.rel ? `${issue.rel}: ${issue.message}` : issue.message,
      });
    }
  }

  private lastEmit = 0;
  private emitPending: NodeJS.Timeout | null = null;

  /** At most a few status messages a second, however fast bytes move. */
  private emitStatus() {
    // The store closes on stop; nothing reads it after.
    if (this.stopped) return;
    const send = () => {
      this.lastEmit = Date.now();
      this.emitPending = null;
      this.deps.emit({ type: "status", status: this.status() });
    };
    if (this.emitPending) return;
    const wait = 250 - (Date.now() - this.lastEmit);
    if (wait <= 0) send();
    else this.emitPending = setTimeout(send, wait);
  }

  // Optional status fields; each read is one branch.
  // fallow-ignore-next-line complexity
  status(): EngineStatus {
    const { config } = this;
    const pairs = config?.pairs ?? [];
    const conflicts = this.store.conflicts().filter((conflict) => {
      const pair = pairs.find((each) => each.id === conflict.pairId);
      return pair && existsSync(localPath(pair.localPath, conflict.copyRel));
    });
    const active = this.activity.filter((each) => each.state === "active");
    return {
      state: this.signedOut
        ? "signed-out"
        : config?.paused
          ? "paused"
          : (this.failure ??
            (this.running
              ? "syncing"
              : this.lastSyncAt === null
                ? "starting"
                : "idle")),
      needsReview: this.failure === "problem" && this.needsReview,
      pendingFiles: active.length + this.waiting.files,
      uploadSpeed: this.uploadMeter.speed,
      uploadRemainingBytes:
        this.uploadMeter.remaining + this.waiting.uploadBytes,
      pendingBytes:
        this.waiting.bytes +
        active.reduce(
          (sum, each) => sum + Math.max(0, each.bytes - each.doneBytes),
          0,
        ),
      movedBytes:
        this.movedBytes + active.reduce((sum, each) => sum + each.doneBytes, 0),
      uncheckedFolders: this.unchecked,
      waitingFiles: this.syncing?.pass?.waitingFiles() ?? {
        next: [],
        biggest: [],
      },
      fileCount: pairs.reduce(
        (sum, pair) => sum + this.store.fileCount(pair.id),
        0,
      ),
      activity: this.activity,
      conflicts,
      issues: this.issues.filter((issue) => issue.kind !== "link"),
      links: this.issues.filter((issue) => issue.kind === "link"),
      folderSizes: this.sizes,
    };
  }
}
