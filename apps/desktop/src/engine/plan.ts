import { buildConflictCopyName } from "@staaash/config/file-names";

import type { Issue, SyncMode } from "../shared/types";
import type { LocalEntry } from "./local";
import { UNKNOWN_INO, sameStat } from "./local";
import { baseName, joinRel, parentRel, pathKey } from "./names";
import type { ScopedItem, SkippedItem } from "./remote";
import type { BaseEntry, RemoteItem } from "./store";

/** A local entry, with its checksum when the planner needs it. */
export type LocalFile = LocalEntry & { checksum?: string };

export type Action =
  /** A server move or rename, repeated on this computer. */
  | { kind: "move-local"; from: string; to: string; remote: RemoteItem }
  /** A move or rename on this computer, repeated on the server. */
  | {
      kind: "move-remote";
      from: string;
      to: string;
      base: BaseEntry;
      local: LocalFile;
    }
  | { kind: "mkdir"; rel: string; remote: RemoteItem }
  | { kind: "create-remote-folder"; rel: string; local: LocalFile }
  /** `expect` is the local file being replaced, null when there is none. */
  | {
      kind: "download";
      rel: string;
      remote: RemoteItem;
      expect: LocalFile | null;
    }
  | {
      kind: "upload";
      rel: string;
      local: LocalFile;
      replace: { remoteId: string; rev: number } | null;
    }
  /** Upload-only folders: this computer wins, the server's content becomes an older version. */
  | { kind: "keep-mine"; rel: string; local: LocalFile; remote: RemoteItem }
  /** Renames the local version aside so both versions survive. */
  | {
      kind: "conflict-copy";
      rel: string;
      local: LocalFile;
      localOnly: boolean;
      /** The server has no checksum: compare contents before setting aside. */
      unverified?: { remote: RemoteItem; checksum: string | null };
    }
  | { kind: "trash-local"; rel: string; local: LocalFile }
  | { kind: "trash-remote"; rel: string; remote: RemoteItem }
  /** Both sides agree; record it without moving bytes. */
  | { kind: "link"; rel: string; local: LocalFile; remote: RemoteItem }
  | { kind: "forget"; rel: string }
  /** An opened file's copy was deleted here: stop syncing it. */
  | { kind: "close"; rel: string; remoteId: string };

/**
 * A path sync leaves alone this pass: an ignored name, a link, something
 * that could not be read, or a server name this computer cannot hold. Its
 * absence from the side lists is never a deletion.
 */
export type Excluded = {
  side: "local" | "remote";
  rel: string;
  /** What is there locally, so a rename to an ignored name is not a delete. */
  seen?: LocalEntry;
  /** The server id, so a server rename to an ignored name is not a delete. */
  remoteId?: string;
};

/** Everything on one side of a pair disappeared; this needs a person. */
export type Hold = { side: "local" | "server" };

export type PlanInput = {
  pairId: string;
  mode: SyncMode;
  local: LocalFile[];
  remote: ScopedItem[];
  skipped: SkippedItem[];
  excluded: Excluded[];
  base: BaseEntry[];
  /** Set once the person said an emptied side is what they meant. */
  allowEmptied?: boolean;
  /** The folder of files opened from the web drive: nothing here deletes on the server. */
  opened?: boolean;
  /** The server keeps the bytes a replace takes over; before 2.2 it deletes them. */
  keepsVersions: boolean;
};

export type Plan = {
  actions: Action[];
  issues: Issue[];
  hold: Hold | null;
  /** Local files whose checksum the planner needs before it can decide. */
  needsHash: LocalFile[];
};

const EMPTIED_HOLD_FILES = 10;

const depth = (rel: string) => rel.split("/").length;

/** Some server files have no checksum; only their revision can show a change. */
const sameOnServer = (previous: BaseEntry, item: RemoteItem) =>
  item.checksum === null
    ? previous.rev === item.rev
    : item.checksum === previous.checksum;

/** Whether `key` or one of its folders is in one of the sets. */
export const covered = (key: string, ...sets: Set<string>[]) => {
  for (let each = key; each; each = parentRel(each)) {
    if (sets.some((set) => set.has(each))) return true;
  }
  return false;
};

/** The folders above every key that is not clean. */
export const dirtyFolders = (
  keys: Iterable<string>,
  isClean: (key: string) => boolean,
) => {
  const dirty = new Set<string>();
  for (const key of keys) {
    if (isClean(key)) continue;
    for (let parent = parentRel(key); parent; parent = parentRel(parent)) {
      if (dirty.has(parent)) break;
      dirty.add(parent);
    }
  }
  return dirty;
};

/** Both sides and the base, indexed the ways the planner looks them up. */
type View = {
  mode: SyncMode;
  opened: boolean;
  keepsVersions: boolean;
  local: Map<string, LocalFile>;
  remote: Map<string, ScopedItem>;
  base: Map<string, BaseEntry>;
  remoteById: Map<string, ScopedItem>;
  /** Local entries the base does not know, by inode: candidates for moves. */
  localByIno: Map<string, LocalFile>;
  /** Excluded paths, and the local entries and server ids behind them. */
  hidden: {
    keys: Set<string>;
    byIno: Map<string, LocalEntry>;
    ids: Set<string>;
  };
  /** Folders with an excluded path inside, by side; they are never trashed. */
  hiddenUnder: { local: Set<string>; remote: Set<string> };
};

/** One path, as each side and the base see it. */
type Cell = {
  key: string;
  rel: string;
  here: LocalFile | undefined;
  there: ScopedItem | undefined;
  previous: BaseEntry | undefined;
};

const byIno = <T extends LocalEntry>(entries: T[]) =>
  new Map(
    entries
      .filter((entry) => entry.ino !== UNKNOWN_INO)
      .map((entry) => [entry.ino, entry]),
  );

const view = (input: PlanInput): View => {
  const base = new Map(input.base.map((entry) => [pathKey(entry.rel), entry]));
  const excluded: Excluded[] = [
    ...input.excluded,
    ...input.skipped.map((skip) => ({
      side: "remote" as const,
      rel: skip.rel,
      remoteId: skip.item.id,
    })),
  ];
  const under = (side: Excluded["side"]) =>
    dirtyFolders(
      excluded
        .filter((each) => each.side === side)
        .map((each) => pathKey(each.rel)),
      () => false,
    );
  return {
    mode: input.mode,
    opened: input.opened ?? false,
    keepsVersions: input.keepsVersions,
    local: new Map(input.local.map((entry) => [pathKey(entry.rel), entry])),
    remote: new Map(input.remote.map((each) => [pathKey(each.rel), each])),
    base,
    remoteById: new Map(input.remote.map((each) => [each.item.id, each])),
    localByIno: byIno(
      input.local.filter((entry) => !base.has(pathKey(entry.rel))),
    ),
    hidden: {
      keys: new Set(excluded.map((each) => pathKey(each.rel))),
      byIno: byIno(excluded.flatMap((each) => each.seen ?? [])),
      ids: new Set(excluded.flatMap((each) => each.remoteId ?? [])),
    },
    hiddenUnder: { local: under("local"), remote: under("remote") },
  };
};

/**
 * Whether a local entry is the synced one under another path. Disks give the
 * inode of a deleted item to the next new one, so it proves nothing alone.
 */
const sameItem = (
  previous: BaseEntry,
  found: LocalEntry | undefined,
  unsure: (found: LocalEntry) => boolean,
) =>
  found?.type === previous.type &&
  (previous.born && found.born ? previous.born === found.born : unsure(found));

/**
 * Where a synced item moved to on this computer. Taking a new folder for a
 * deleted one would put its files behind the old folder's share links, so a
 * folder without a creation time must still hold a file it had. A file may
 * have been edited since.
 */
const movedHere = (v: View, previous: BaseEntry) => {
  const found = v.localByIno.get(previous.ino);
  const from = `${pathKey(previous.rel)}/`;
  const holdsKnownFile = ({ rel }: LocalEntry) =>
    previous.type === "file" ||
    [...v.base].some(([key, entry]) => {
      if (entry.type !== "file" || !key.startsWith(from)) return false;
      const here = v.local.get(`${pathKey(rel)}/${key.slice(from.length)}`);
      return here !== undefined && sameStat(here, entry);
    });
  return sameItem(previous, found, holdsKnownFile) ? found : undefined;
};

/** Renamed to a name sync leaves alone. When unsure, nothing is deleted. */
const hiddenHere = (v: View, previous: BaseEntry) =>
  sameItem(previous, v.hidden.byIno.get(previous.ino), () => true);

/**
 * Synced folders renamed on either side to a name sync leaves alone. Their
 * old paths, and everything under them, are forgotten, never deleted.
 */
const vanishedFolders = (v: View) =>
  new Set(
    [...v.base]
      .filter(
        ([key, entry]) =>
          entry.type === "folder" &&
          !covered(key, v.hidden.keys) &&
          (hiddenHere(v, entry) || v.hidden.ids.has(entry.remoteId)),
      )
      .map(([key]) => key),
  );

/** The server item still exists somewhere, so a missing local path is not a delete. */
const stillOnServer = (v: View, previous: BaseEntry) =>
  v.remoteById.has(previous.remoteId) || v.hidden.ids.has(previous.remoteId);

/** The local file or folder still exists somewhere, so a missing path is not a delete. */
const stillHere = (v: View, previous: BaseEntry) =>
  movedHere(v, previous) !== undefined || hiddenHere(v, previous);

/**
 * An unmounted drive often leaves an empty mount folder behind. Emptying a
 * small folder on purpose is normal; emptying a big one needs a yes.
 */
const holdFor = (input: PlanInput): Hold | null => {
  if (input.allowEmptied || input.opened) return null;
  const files = input.base.filter((entry) => entry.type === "file").length;
  if (files < EMPTIED_HOLD_FILES) return null;
  if (input.local.length === 0 && input.mode === "two-way") {
    return { side: "local" };
  }
  if (input.remote.length === 0 && input.mode !== "upload") {
    return { side: "server" };
  }
  return null;
};

type Move = { target: string; action: Action | null };

/** A server move this computer can repeat; null action while its folder is missing. */
// Each check rules out a look-alike that is not a move.
// fallow-ignore-next-line complexity
const serverMove = (v: View, entry: BaseEntry): Move | null => {
  const key = pathKey(entry.rel);
  const onServer = v.remoteById.get(entry.remoteId);
  const here = v.local.get(key);
  if (v.mode === "upload" || !onServer || pathKey(onServer.rel) === key) {
    return null;
  }
  const target = pathKey(onServer.rel);
  if (here?.type !== entry.type || v.local.has(target)) return null;
  // Following a rename moves no bytes, so an unknown id need not block it.
  const known = entry.ino === UNKNOWN_INO ? { ...entry, ino: here.ino } : entry;
  if (entry.type === "file" && !sameStat(here, known)) return null;
  const ready =
    !parentRel(target) || v.local.get(parentRel(target))?.type === "folder";
  return {
    target,
    action: ready
      ? {
          kind: "move-local",
          from: here.rel,
          to: onServer.rel,
          remote: onServer.item,
        }
      : null,
  };
};

/**
 * A move and rename is two server calls. A stop between them leaves the
 * server item with the new folder and the old name, or the other way round.
 */
const halfway = (from: string, there: string, to: string) =>
  (parentRel(there) === parentRel(to) && baseName(there) === baseName(from)) ||
  (parentRel(there) === parentRel(from) && baseName(there) === baseName(to));

/** A local move that the server can repeat. */
// Each check rules out a look-alike that is not a move.
// fallow-ignore-next-line complexity
const localMove = (v: View, entry: BaseEntry): Move | null => {
  const key = pathKey(entry.rel);
  const onServer = v.remoteById.get(entry.remoteId);
  if (v.mode === "download" || v.local.has(key) || !onServer) return null;
  const moved = movedHere(v, entry);
  if (!moved) return null;
  if (entry.type === "file" && !sameStat(moved, entry)) return null;
  const target = pathKey(moved.rel);
  const there = pathKey(onServer.rel);
  if (there !== key && !halfway(key, there, target)) return null;
  if (there !== target && v.remote.has(target)) return null;
  const ready =
    !parentRel(target) ||
    v.remote.get(parentRel(target))?.item.type === "folder";
  return {
    target,
    action: ready
      ? {
          kind: "move-remote",
          from: entry.rel,
          to: moved.rel,
          base: entry,
          local: moved,
        }
      : null,
  };
};

/**
 * Moves come first and alone. Paths that are mid-move are left out of the
 * rest of the plan, so a move is never mistaken for a delete plus a new file.
 */
const planMoves = (v: View, base: BaseEntry[]) => {
  const pending = new Set<string>();
  const moves: Action[] = [];
  const sorted = [...base].sort((a, b) => depth(a.rel) - depth(b.rel));
  const blocked = (key: string) => covered(key, pending, v.hidden.keys);
  for (const entry of sorted) {
    const key = pathKey(entry.rel);
    if (blocked(key)) continue;
    const move = serverMove(v, entry) ?? localMove(v, entry);
    if (!move || blocked(move.target)) continue;
    pending.add(key);
    pending.add(move.target);
    if (move.action) moves.push(move.action);
  }
  return { moves, pending };
};

/** Folders whose contents changed on a side since the base, so they stay. */
const dirtySides = (v: View) => ({
  local: union(
    v.hiddenUnder.local,
    dirtyFolders(v.local.keys(), (key) => {
      const here = v.local.get(key);
      const previous = v.base.get(key);
      if (!here) return true;
      if (previous?.type !== here.type) return false;
      return here.type === "folder" || sameStat(here, previous);
    }),
  ),
  remote: union(
    v.hiddenUnder.remote,
    dirtyFolders(v.remote.keys(), (key) => {
      const there = v.remote.get(key);
      const previous = v.base.get(key);
      if (!there) return true;
      if (previous?.remoteId !== there.item.id) return false;
      return there.item.type === "folder" || sameOnServer(previous, there.item);
    }),
  ),
});

const union = (a: Set<string>, b: Set<string>) => new Set([...a, ...b]);

type Decision = { action: Action | null; gone?: boolean };

/** The saved id was unknown and the disk now gives one worth saving. */
const idToSave = (previous: BaseEntry | undefined, here: LocalFile) =>
  previous?.ino === UNKNOWN_INO && here.ino !== UNKNOWN_INO;

const folderOnBothSides = ({
  rel,
  here,
  there,
  previous,
}: Cell & { here: LocalFile; there: ScopedItem }): Decision =>
  previous?.remoteId !== there.item.id
    ? { action: { kind: "link", rel, local: here, remote: there.item } }
    : { action: null };

/** A folder only the server has: new there, or deleted here. */
// The delete needs every guard; each mode then has its own answer.
// fallow-ignore-next-line complexity
const folderOnlyThere = (
  v: View,
  { key, rel, there, previous }: Cell & { there: ScopedItem },
  dirty: Set<string>,
): Decision => {
  // Deleting opened copies closes them; the files inside close one by one.
  if (v.opened && previous && !stillHere(v, previous)) {
    return { action: { kind: "forget", rel } };
  }
  // Upload-only works like a backup: nothing is deleted on the server.
  if (
    previous &&
    v.mode === "two-way" &&
    !dirty.has(key) &&
    !stillHere(v, previous)
  ) {
    return {
      action: { kind: "trash-remote", rel, remote: there.item },
      gone: true,
    };
  }
  if (v.mode !== "upload") {
    return { action: { kind: "mkdir", rel: there.rel, remote: there.item } };
  }
  return { action: previous ? { kind: "forget", rel } : null };
};

/** A folder only this computer has: new here, or deleted on the server. */
// The delete needs every guard; each mode then has its own answer.
// fallow-ignore-next-line complexity
const folderOnlyHere = (
  v: View,
  { key, rel, here, previous }: Cell & { here: LocalFile },
  dirty: Set<string>,
): Decision => {
  if (
    previous &&
    v.mode !== "upload" &&
    !dirty.has(key) &&
    !stillOnServer(v, previous)
  ) {
    return { action: { kind: "trash-local", rel, local: here }, gone: true };
  }
  if (v.mode !== "download") {
    return { action: { kind: "create-remote-folder", rel, local: here } };
  }
  return { action: previous ? { kind: "forget", rel } : null };
};

const planFolder = (
  v: View,
  cell: Cell,
  dirty: ReturnType<typeof dirtySides>,
): Decision => {
  const { here, there } = cell;
  if (here && there) return folderOnBothSides({ ...cell, here, there });
  if (there) return folderOnlyThere(v, { ...cell, there }, dirty.remote);
  if (here) return folderOnlyHere(v, { ...cell, here }, dirty.local);
  return { action: cell.previous ? { kind: "forget", rel: cell.rel } : null };
};

/** Both sides have the file; `mine` is the local checksum. */
// The three-way rule for a file both sides have.
// fallow-ignore-next-line complexity
const fileOnBothSides = (
  v: View,
  { rel, here, there, previous }: Cell & { here: LocalFile; there: ScopedItem },
  mine: string | null,
): Action | null => {
  const theirs = there.item.checksum;
  const sameItem = previous?.remoteId === there.item.id;
  if (mine === theirs) {
    const stale =
      !sameItem || previous.rev !== there.item.rev || !sameStat(here, previous);
    return stale
      ? { kind: "link", rel, local: here, remote: there.item }
      : null;
  }
  const localChanged = !previous || mine !== previous.checksum;
  const remoteChanged = !sameItem || !sameOnServer(previous, there.item);
  if (!localChanged && !remoteChanged) return null;
  if (localChanged && remoteChanged) {
    if (v.mode !== "upload") {
      return {
        kind: "conflict-copy",
        rel,
        local: here,
        localOnly: v.mode === "download",
        ...(theirs === null
          ? { unverified: { remote: there.item, checksum: mine } }
          : {}),
      };
    }
    // A replace would lose the server's edit, so it goes to the trash instead.
    if (!v.keepsVersions) {
      return { kind: "keep-mine", rel, local: here, remote: there.item };
    }
  }
  if (localChanged) {
    return v.mode === "download"
      ? { kind: "conflict-copy", rel, local: here, localOnly: true }
      : {
          kind: "upload",
          rel,
          local: here,
          replace: { remoteId: there.item.id, rev: there.item.rev },
        };
  }
  return v.mode === "upload"
    ? null
    : { kind: "download", rel, remote: there.item, expect: here };
};

/** Only this computer has the file: new here, or deleted on the server. */
// One branch per mode, plus the move guard.
// fallow-ignore-next-line complexity
const fileOnlyHere = (
  v: View,
  { rel, here, previous }: Cell & { here: LocalFile },
): Action | null => {
  // The server item moved somewhere this computer could not follow. Keep
  // the local file; it syncs as a new one.
  if (previous && stillOnServer(v, previous)) {
    return { kind: "forget", rel };
  }
  const unchanged =
    previous !== undefined &&
    (sameStat(here, previous) ||
      (idToSave(previous, here) && here.checksum === previous.checksum));
  if (v.mode === "upload" || (v.mode === "two-way" && !unchanged)) {
    return { kind: "upload", rel, local: here, replace: null };
  }
  if (unchanged) return { kind: "trash-local", rel, local: here };
  return previous ? { kind: "forget", rel } : null;
};

/** Only the server has the file: new there, or deleted here. */
// One branch per mode, plus the move guard.
// fallow-ignore-next-line complexity
const fileOnlyThere = (
  v: View,
  { rel, there, previous }: Cell & { there: ScopedItem },
): Action | null => {
  const unchanged =
    previous?.remoteId === there.item.id && sameOnServer(previous, there.item);
  // An opened copy deleted here closes, even when the drive changed since.
  if (
    v.opened &&
    previous?.remoteId === there.item.id &&
    !stillHere(v, previous)
  ) {
    return { kind: "close", rel, remoteId: there.item.id };
  }
  if (v.mode === "download" || (v.mode === "two-way" && !unchanged)) {
    return {
      kind: "download",
      rel: there.rel,
      remote: there.item,
      expect: null,
    };
  }
  // Moved on this computer in a way the server could not follow.
  if (previous && stillHere(v, previous)) {
    return { kind: "forget", rel };
  }
  if (unchanged && v.mode === "two-way") {
    return { kind: "trash-remote", rel, remote: there.item };
  }
  return previous ? { kind: "forget", rel } : null;
};

/**
 * Decides what to do with every path in one pair. Pure: the engine reads both
 * sides, calls this, runs the actions, and plans again until nothing is left.
 */
// Hold, moves, then every path, in that order.
// fallow-ignore-next-line complexity
export const plan = (input: PlanInput): Plan => {
  const issues: Issue[] = input.skipped.map((skip) => ({
    pairId: input.pairId,
    rel: skip.rel,
    source: "scan",
    kind: "invalid-name",
    message: skip.reason,
    remoteId: skip.item.id,
  }));
  const empty = { actions: [], issues, hold: null, needsHash: [] };
  const hold = holdFor(input);
  if (hold) return { ...empty, hold };

  const v = view(input);
  const { moves, pending } = planMoves(v, input.base);
  if (moves.length > 0) return { ...empty, actions: moves };

  const needsHash: LocalFile[] = [];
  const dirty = dirtySides(v);
  const actions: Action[] = [];
  const gone = new Set<string>();
  const vanished = vanishedFolders(v);
  const keys = [
    ...new Set([...v.local.keys(), ...v.remote.keys(), ...v.base.keys()]),
  ];
  for (const key of keys.sort((a, b) => depth(a) - depth(b))) {
    if (covered(key, pending, gone, v.hidden.keys)) continue;
    if (covered(key, vanished)) {
      // Renamed out of sight; the other side's copy syncs again as new.
      const previous = v.base.get(key);
      if (previous) actions.push({ kind: "forget", rel: previous.rel });
      continue;
    }
    const here = v.local.get(key);
    const there = v.remote.get(key);
    const previous = v.base.get(key);
    const cell = {
      key,
      rel: here?.rel ?? there?.rel ?? previous?.rel ?? key,
      here,
      there,
      previous,
    };
    const decision = decide(v, cell, dirty, needsHash);
    if (decision.action) actions.push(decision.action);
    if (decision.gone) gone.add(key);
  }
  return { actions, issues, hold: null, needsHash };
};

// One branch per combination of local, server and base.
// fallow-ignore-next-line complexity
const decide = (
  v: View,
  cell: Cell,
  dirty: ReturnType<typeof dirtySides>,
  needsHash: LocalFile[],
): Decision => {
  const { here, there, previous } = cell;
  if (here && there && here.type !== there.item.type) {
    return {
      action:
        v.mode === "upload"
          ? null
          : {
              kind: "conflict-copy",
              rel: cell.rel,
              local: here,
              localOnly: v.mode === "download",
            },
    };
  }
  if ((here?.type ?? there?.item.type ?? previous?.type) === "folder") {
    return planFolder(v, cell, dirty);
  }
  if (here && there) {
    const mine = checksumOf(here, previous);
    if (mine === undefined) {
      needsHash.push(here);
      return { action: null };
    }
    return { action: fileOnBothSides(v, { ...cell, here, there }, mine) };
  }
  if (here) {
    // Size and time can't prove an edit away, and an edit beats a delete.
    if (idToSave(previous, here) && here.checksum === undefined) {
      needsHash.push(here);
      return { action: null };
    }
    return { action: fileOnlyHere(v, { ...cell, here }) };
  }
  if (there) return { action: fileOnlyThere(v, { ...cell, there }) };
  return { action: previous ? { kind: "forget", rel: cell.rel } : null };
};

/** The local checksum when it is known without reading the file. */
const checksumOf = (entry: LocalFile, previous: BaseEntry | undefined) => {
  if (previous && sameStat(entry, previous)) return previous.checksum;
  return entry.checksum;
};

/** The first conflict copy name for `rel` that is free in its folder. */
export const conflictCopyName = (
  rel: string,
  deviceName: string,
  now: Date,
  taken: (rel: string) => boolean,
) => {
  for (let attempt = 1; ; attempt += 1) {
    const candidate = joinRel(
      parentRel(rel),
      buildConflictCopyName(baseName(rel), deviceName, now, attempt),
    );
    if (!taken(candidate)) return candidate;
  }
};
