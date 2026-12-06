import { createHash, randomUUID } from "node:crypto";
import { constants, watch, type FSWatcher } from "node:fs";
import {
  copyFile,
  link,
  mkdir,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import path from "node:path";

import { ApiError, SignedOutError, type Api } from "../engine/api";
import { conflictCopyName } from "../engine/plan";
import { Throttle, downloadToTemp } from "../engine/transfer";
import type { OpenFilesInfo } from "../shared/types";

/**
 * A save is one request of up to 128 MB, and a new file's request also
 * carries its form fields, so a copy up to this size always fits.
 */
export const OPEN_MAX_BYTES = 127 * 1024 * 1024;
const OPEN_MAX_LABEL = `${OPEN_MAX_BYTES / 1024 / 1024} MB`;
/** A copy whose last save reached the server this long ago, unchanged since, goes. */
export const KEEP_SAVED_MS = 7 * 24 * 60 * 60 * 1000;
/** Programs save in bursts: a temporary file, a rename, a lock file. */
const SETTLE_MS = 2000;
/** Catches changes the watcher missed, and retries saves that failed. */
const SWEEP_MS = 60_000;
/** A server that takes the request but never answers can't hold up the next file. */
const ANSWER_MS = 60_000;
/** Sending or fetching `bytes`: a minute, plus the bytes at 25 KB/s, so a slow line still finishes. */
const transferMs = (bytes: number) =>
  ANSWER_MS + Math.ceil(Math.max(bytes, 0) / 25);

/** Opening these runs them, so a link must never open one. */
const RUNS_CODE = new Set(
  (
    "exe msi msix appx bat cmd com scr pif cpl msc ps1 psm1 vbs vbe js jse wsf wsh hta " +
    "lnk url reg jar app command tool pkg mpkg terminal workflow scpt " +
    "sh bash zsh csh ksh fish run appimage desktop deb rpm flatpakref snap " +
    "py pyw pyc pyz rb pl"
  ).split(" "),
);

export const runsCode = (name: string) =>
  RUNS_CODE.has(path.extname(name).slice(1).toLowerCase());

/** The server and ticket of a staaash://open link, or null for anything else. */
export const parseOpenLink = (link: string) => {
  const url = URL.parse(link);
  if (url?.protocol !== "staaash:" || url.hostname !== "open") return null;
  const server = URL.parse(url.searchParams.get("server") ?? "");
  const ticket = url.searchParams.get("ticket");
  if (!server || !/^https?:$/.test(server.protocol) || !ticket) return null;
  return { server: server.origin, ticket };
};

/** One file opened from the web drive into the open files folder. */
type OpenRecord = {
  fileId: string;
  path: string;
  folderId: string | null;
  name: string;
  /** The server revision and content the copy last matched. */
  rev: number;
  checksum: string;
  size: number;
  mtimeMs: number;
  /** When the copy last matched the server or was opened again. */
  usedAt: number;
  /** The folder it was put in, as `dirIdentity` gives it. */
  folder: string | null;
  /**
   * A save that went out without a known answer; resending the key replays
   * it. A copy made for a clash keeps its first name and folder, since the
   * server only replays a key for the same request.
   */
  pending?: {
    checksum: string;
    key: string;
    /** Where this save goes as a new file, once chosen; `again` when the file was deleted. */
    copy?: { name: string; folderId: string | null; again?: boolean };
  };
  /** Earlier saves since the last match whose answer never came. The server may have any of them. */
  sent?: string[];
  /** The file went into Locked; its copy waits here until it is opened again. */
  lockedAway?: boolean;
};

type OpenedFile = Awaited<ReturnType<Api["openFile"]>>["file"];

export type OpenFilesDeps = {
  /** Null while signed out. Requests stop when `signal` aborts. */
  api: (signal?: AbortSignal) => Api | null;
  serverUrl: () => string | null;
  folder: () => string;
  /**
   * One per account, so unsent saves wait for that account to sign in again.
   * Null until the account is known.
   */
  recordsFile: () => string | null;
  deviceName: () => string;
  /** The synced copy of the file at this revision in a two-way folder. */
  findSynced: (fileId: string, rev: number) => Promise<string | null>;
  /** Resolves to an error message, or "" when the file opened. */
  openPath: (file: string) => Promise<string>;
  /** To the computer's trash, so a copy removed by mistake can come back. */
  trash: (file: string) => Promise<void>;
  notify: (title: string, body: string) => void;
  log: (stage: string, error: unknown) => void;
  now?: () => number;
};

const sha256 = (body: Buffer) =>
  createHash("sha256").update(body).digest("hex");

const exists = (file: string) =>
  stat(file).then(
    () => true,
    () => false,
  );

/** Which folder this is: one made again at the same path is another. */
const dirIdentity = async (dir: string) => {
  const info = await stat(dir, { bigint: true }).catch(() => null);
  return info && `${info.dev}:${info.ino}`;
};

/**
 * Missing from the very folder it was put in. Not a copy that can't be read
 * for now, and not one on an unplugged drive, even when an empty mount point
 * or a folder made again stands at that path.
 */
const gone = async (record: OpenRecord) =>
  (await stat(record.path).then(
    () => false,
    (error: NodeJS.ErrnoException) => error.code === "ENOENT",
  )) &&
  // An identity that couldn't be read on either side keeps the record.
  record.folder !== null &&
  (await dirIdentity(path.dirname(record.path))) === record.folder;

type Details = {
  id?: string;
  storageRevision?: number;
  contentChecksum?: string | null;
  parentId?: string | null;
};
/** The file as the server has it now, sent with a 409. */
const detailsOf = (error: unknown) =>
  error instanceof ApiError
    ? ((error.body?.details ?? undefined) as Details | undefined)
    : undefined;

/** What a file system without hard links answers to one. */
const NO_LINKS = new Set(["EPERM", "ENOTSUP", "ENOSYS", "EXDEV", "EINVAL"]);

/**
 * Puts the finished download at `target`, never over a file. A hard link
 * appears whole, in one step. Drives without hard links, such as FAT, get a
 * copy that never overwrites, and no known size or time, so the first check
 * reads its content.
 */
const publish = async (temp: string, target: string, links: boolean) => {
  try {
    if (links) await link(temp, target);
    else await copyFile(temp, target, constants.COPYFILE_EXCL);
    return "placed";
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code === "EEXIST") return "taken";
    if (links && NO_LINKS.has(code ?? "")) return "no links";
    throw error;
  }
};

const isApiError = (error: unknown, status: number, code?: string) =>
  error instanceof ApiError &&
  error.status === status &&
  (!code || error.code === code);

/**
 * Files opened from the web drive in a program on this computer. A file in a
 * two-way synced folder opens there and sync carries the save. Any other file
 * gets a copy in the open files folder, which is watched: each save goes back
 * through the server's save route, checked against the revision it came from,
 * so a change made elsewhere is never replaced. A copy is only deleted once
 * the server has everything in it.
 */
export class OpenFiles {
  private records = new Map<string, OpenRecord>();
  private loaded: Promise<void> | null = null;
  private writing: Promise<void> = Promise.resolve();
  private opening: Promise<void> = Promise.resolve();
  /** Between a sign-out and the next start, so no open lands in the wrong account. */
  private closed = false;
  /** Ends this account's requests at sign-out, so a server that hangs can't hold it up. */
  private session = new AbortController();
  private watchers = new Map<string, FSWatcher>();
  private timers = new Map<string, NodeJS.Timeout>();
  private sweeper: NodeJS.Timeout | null = null;
  /** One check at a time per copy. */
  private busy = new Map<string, Promise<void>>();
  /** Copies whose first save after opening was announced. */
  private announced = new Set<string>();
  /** Problems already announced, so a retry every minute stays quiet. */
  private warned = new Set<string>();
  private readonly now: () => number;

  constructor(private readonly deps: OpenFilesDeps) {
    this.now = deps.now ?? Date.now;
  }

  /** Loads the records, watches the copies and sends saves made while the app was closed. */
  start() {
    this.closed = false;
    if (this.session.signal.aborted) this.session = new AbortController();
    this.sweeper ??= setInterval(() => void this.sweep(), SWEEP_MS);
    this.sweeper.unref?.();
    return this.sweep();
  }

  stop() {
    if (this.sweeper) clearInterval(this.sweeper);
    this.sweeper = null;
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    for (const watcher of this.watchers.values()) watcher.close();
    this.watchers.clear();
  }

  private load() {
    const file = this.deps.recordsFile();
    if (!file)
      return Promise.reject(
        new Error(
          "Staaash Desktop is still finding your account. Try again in a moment.",
        ),
      );
    this.loaded ??= readFile(file, "utf8").then(
      async (text) => {
        let records: OpenRecord[];
        try {
          records = JSON.parse(text) as OpenRecord[];
        } catch (error) {
          // Kept beside it for a person to look at; a new list starts.
          this.deps.log("reading open files", error);
          await rename(file, `${file}.damaged-${this.now()}`);
          return;
        }
        for (const record of records) this.records.set(record.path, record);
      },
      (error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return;
        // Unreadable for now: nothing writes over it until a later read works.
        this.loaded = null;
        throw error;
      },
    );
    return this.loaded;
  }

  /** Loads the records for background work, which skips a turn when they can't be read. */
  private ready() {
    return this.load().then(
      () => true,
      (error: unknown) => {
        this.deps.log("reading open files", error);
        return false;
      },
    );
  }

  /** Written one at a time, through a temporary file, so a crash never leaves half a list. */
  private persist() {
    const file = this.deps.recordsFile();
    // Only after a load, which needs the account; nothing to write without it.
    if (!file) return Promise.resolve();
    const text = JSON.stringify([...this.records.values()]);
    const run = this.writing.then(async () => {
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(`${file}.tmp`, text, { flush: true });
      await rename(`${file}.tmp`, file);
    });
    this.writing = run.catch((error: unknown) =>
      this.deps.log("saving the open files list", error),
    );
    return run;
  }

  /**
   * Opens the file a staaash://open link names. Problems become
   * notifications. One at a time, so two files with the same name never pick
   * the same copy.
   */
  openLink(link: string) {
    this.opening = this.opening
      .then(() => this.open(link))
      .catch((error: unknown) => {
        this.deps.log("opening a file from the web drive", error);
        this.deps.notify("Couldn't open the file", this.problem(error));
      });
    return this.opening;
  }

  private signal(ms: number) {
    return AbortSignal.any([AbortSignal.timeout(ms), this.session.signal]);
  }

  private api(ms: number) {
    return this.closed ? null : this.deps.api(this.signal(ms));
  }

  private problem(error: unknown) {
    if (error instanceof SignedOutError)
      return "This device was signed out. Sign in again, then open the file from Staaash again.";
    if (isApiError(error, 404))
      return "It's no longer in your drive, or it's in Locked. Locked files open only in the browser.";
    if (error instanceof ApiError) return error.message;
    return error instanceof Error ? error.message : String(error);
  }

  private async open(link: string) {
    const parsed = parseOpenLink(link);
    if (!parsed) throw new Error("That link isn't a Staaash file link.");
    const api = this.api(ANSWER_MS);
    const serverUrl = this.deps.serverUrl();
    if (!api || !serverUrl)
      throw new Error("Sign in to Staaash Desktop, then open the file again.");
    if (new URL(serverUrl).origin !== parsed.server)
      throw new Error(
        `The file is on ${parsed.server}, but this app is signed in to ${new URL(serverUrl).origin}.`,
      );
    const { file } = await api.openFile(parsed.ticket);
    if (runsCode(file.name))
      throw new Error(
        `${file.name} is a program or script. Download it instead if you trust it.`,
      );
    if (file.sizeBytes > OPEN_MAX_BYTES)
      throw new Error(
        `${file.name} is over ${OPEN_MAX_LABEL}. Sync its folder to work on it here.`,
      );
    const synced = await this.deps.findSynced(file.id, file.storageRevision);
    const target = synced ?? (await this.copyOf(api, file));
    const failed = await this.deps.openPath(target);
    if (failed)
      throw new Error(`${file.name} has no app to open it: ${failed}`);
  }

  /** The copy to open: the one already here, brought up to date unless it holds unsent changes. */
  private async copyOf(api: Api, file: OpenedFile) {
    await this.load();
    const all = [...this.records.values()].filter(
      (record) => record.fileId === file.id,
    );
    for (const record of all)
      if (await gone(record)) this.records.delete(record.path);
    // One that can't be reached now, such as on an unplugged drive, keeps
    // its record and is sent once it is back; a new copy opens meanwhile.
    let known: OpenRecord | undefined;
    for (const record of all)
      if (!known && (await exists(record.path))) known = record;
    if (known) {
      known.lockedAway = false;
      this.announced.delete(known.path);
      this.watch(known.path);
      await this.check(known);
      // A newer revision never writes over a copy. One with nothing unsent
      // goes to the trash and the new one downloads under another name; a
      // changed one, or one still open in Office, opens as it is. After a
      // clash the copy saves to its own file, so it isn't stale.
      const stale =
        known.fileId === file.id && known.rev < file.storageRevision;
      const replaced =
        stale &&
        (await this.onCopy(
          known,
          async () => (await this.clean(known)) && this.remove(known),
        ));
      // Not when the sweep put it in the trash meanwhile.
      if (!replaced && this.records.get(known.path) === known) {
        // Open again now, so the week before cleanup starts over.
        known.usedAt = this.now();
        await this.persist();
        return known.path;
      }
    }
    const target = await this.download(api, file, known?.path);
    this.watch(target);
    return target;
  }

  /** `name` in the open files folder, numbered when another file has it or it is in `avoid`. */
  private async freePath(name: string, avoid: Set<string>) {
    const folder = this.deps.folder();
    const ext = path.extname(name);
    const stem = name.slice(0, name.length - ext.length);
    for (let n = 1; ; n += 1) {
      const candidate = path.join(
        folder,
        n === 1 ? name : `${stem} (${n})${ext}`,
      );
      if (
        !avoid.has(candidate) &&
        !this.records.has(candidate) &&
        !(await exists(candidate))
      )
        return candidate;
    }
  }

  /** A new copy under a free name; `avoid` is the path of the copy it replaces. */
  private async download(api: Api, file: OpenedFile, avoid?: string) {
    const folder = await this.ensureFolder();
    const { temp, checksum } = await downloadToTemp({
      api,
      fileId: file.id,
      target: path.join(folder, file.name),
      checksum: file.checksum,
      size: file.sizeBytes,
      modifiedAt: null,
      throttle: new Throttle(null),
      onBytes: () => {},
      signal: this.signal(transferMs(file.sizeBytes)),
    });
    let placed: Awaited<ReturnType<typeof this.placeNew>>;
    try {
      placed = await this.placeNew(temp, file.name, avoid);
    } finally {
      await rm(temp, { force: true });
    }
    const { target, info } = placed;
    this.records.set(target, {
      fileId: file.id,
      path: target,
      folderId: file.folderId,
      name: file.name,
      rev: file.storageRevision,
      checksum,
      size: info.size,
      mtimeMs: info.mtimeMs,
      usedAt: this.now(),
      folder: await dirIdentity(folder),
    });
    await this.persist();
    return target;
  }

  /**
   * Only where nothing is yet: a program still holding an older copy may
   * save to a name at any moment, and its save wins over the download.
   */
  private async placeNew(temp: string, name: string, avoid?: string) {
    // Taken before the copy appears, so a save right after it reads as a change.
    const info = await stat(temp);
    let links = true;
    // A dangling link reads as free, then turns out taken.
    const taken = new Set(avoid ? [avoid] : []);
    for (;;) {
      const target = await this.freePath(name, taken);
      const result = await publish(temp, target, links);
      if (result === "placed")
        return { target, info: links ? info : { size: -1, mtimeMs: -1 } };
      if (result === "no links") links = false;
      else taken.add(target);
    }
  }

  /** Watches the folder holding `file`, so a save there is seen. */
  private watch(file: string) {
    const dir = path.dirname(file);
    if (this.watchers.has(dir)) return;
    try {
      const watcher = watch(dir, (_event, name) => {
        const record = name && this.records.get(path.join(dir, name));
        if (record) this.settle(record.path);
      });
      watcher.on("error", (error) =>
        this.deps.log("watching open files", error),
      );
      this.watchers.set(dir, watcher);
    } catch (error) {
      // The minute sweep still finds every save.
      this.deps.log("watching open files", error);
    }
  }

  private settle(file: string) {
    clearTimeout(this.timers.get(file));
    this.timers.set(
      file,
      setTimeout(() => {
        this.timers.delete(file);
        const record = this.records.get(file);
        if (record) void this.check(record);
      }, SETTLE_MS),
    );
  }

  /**
   * Sends the copy's changes, one check at a time per copy. Resolves true when
   * the copy and the server match afterwards.
   */
  private check(record: OpenRecord) {
    return this.onCopy(record, () => this.send(record));
  }

  /** Work on one copy, after the work before it; a failure is logged and reads as false. */
  private onCopy(record: OpenRecord, work: () => Promise<boolean>) {
    const before = this.busy.get(record.path) ?? Promise.resolve();
    const run = before.then(work).catch((error: unknown) => {
      this.deps.log("checking an open file", error);
      return false;
    });
    this.busy.set(
      record.path,
      run.then(() => {}),
    );
    return run;
  }

  /**
   * Removes the copy if the server has all of it and `due` still holds after
   * sending, with no save able to slip in between.
   */
  private removeIfSent(record: OpenRecord, due: () => boolean) {
    return this.onCopy(
      record,
      async () => (await this.send(record)) && due() && this.remove(record),
    );
  }

  private async send(record: OpenRecord) {
    if (this.records.get(record.path) !== record) return false;
    // Taken before any wait: a sign-out meanwhile ends it, so a save never
    // goes out as the next account.
    const { signal: session } = this.session;
    const info = await stat(record.path).catch(() => null);
    if (!info) {
      // Deleted here: nothing left to send, and nothing to keep track of.
      // Unreadable for now or on an unplugged drive: kept for later.
      if (await gone(record)) {
        this.records.delete(record.path);
        await this.persist();
      }
      return false;
    }
    if (
      !record.pending &&
      info.size === record.size &&
      info.mtimeMs === record.mtimeMs
    )
      return true;
    if (info.size > OPEN_MAX_BYTES) return this.tooBig(record);
    const body = await readFile(record.path);
    const after = await stat(record.path).catch(() => null);
    // Still being written; the next change or sweep reads it again.
    if (after?.mtimeMs !== info.mtimeMs || after.size !== info.size)
      return false;
    const checksum = sha256(body);
    if (checksum === record.checksum && !record.pending) {
      record.size = info.size;
      record.mtimeMs = info.mtimeMs;
      await this.persist();
      return true;
    }
    if (record.lockedAway || session.aborted) return false;
    const api = this.api(transferMs(body.length));
    if (!api) return false;
    return this.save(api, record, body, checksum, info);
  }

  private async save(
    api: Api,
    record: OpenRecord,
    body: Buffer,
    checksum: string,
    info: { size: number; mtimeMs: number },
  ) {
    // The same bytes again resend the same request, clash copy name included.
    if (record.pending?.checksum !== checksum) {
      if (record.pending)
        record.sent = [...(record.sent ?? []), record.pending.checksum];
      record.pending = { checksum, key: randomUUID() };
    }
    const { key } = record.pending;
    await this.persist();
    // Any failure, including in the copy a clash or a deletion makes, keeps
    // the save pending for the next try.
    const sent = await this.deliver(
      api,
      record,
      key,
      body,
      checksum,
      info,
    ).catch((error: unknown) => {
      this.failed(record, error);
      return false;
    });
    await this.persist();
    return sent;
  }

  private async deliver(
    api: Api,
    record: OpenRecord,
    key: string,
    body: Buffer,
    checksum: string,
    info: { size: number; mtimeMs: number },
    retried = false,
  ): Promise<boolean> {
    if (record.pending?.copy)
      return this.resend(api, record, body, checksum, info);
    try {
      const saved = await api.saveContent(record.fileId, record.rev, body, key);
      this.matched(record, saved, checksum, info);
      this.announce(record);
      return true;
    } catch (error) {
      if (isApiError(error, 409, "REVISION_MISMATCH")) {
        const rev = retried
          ? null
          : this.ownRevision(record, error as ApiError);
        if (rev === null) {
          const parentId = detailsOf(error)?.parentId;
          await this.keepBoth(api, record, body, checksum, info, parentId);
          return true;
        }
        // Only the revision moved: a rename, or a save of ours whose answer was lost.
        record.rev = rev;
        record.pending = { checksum, key: randomUUID() };
        await this.persist();
        return this.deliver(
          api,
          record,
          record.pending.key,
          body,
          checksum,
          info,
          true,
        );
      }
      // A device sees Locked as missing; a LOCKED answer means the same.
      if (isApiError(error, 404) || isApiError(error, 403, "LOCKED"))
        return this.saveAgain(api, record, body, checksum, info);
      throw error;
    }
  }

  /** The server's revision when the content it holds came from this copy. */
  private ownRevision(record: OpenRecord, error: ApiError) {
    const current = detailsOf(error);
    const content = current?.contentChecksum;
    if (current?.id !== record.fileId || !content) return null;
    const own = content === record.checksum || record.sent?.includes(content);
    return own ? (current.storageRevision ?? null) : null;
  }

  private announce(record: OpenRecord) {
    if (this.announced.has(record.path)) return;
    this.announced.add(record.path);
    this.deps.notify(
      "Saved to Staaash",
      `${record.name} is saved in your drive. Each save keeps the one before as an older version.`,
    );
  }

  private matched(
    record: OpenRecord,
    file: { id: string; storageRevision?: number; folderId: string | null },
    checksum: string,
    info: { size: number; mtimeMs: number },
  ) {
    record.fileId = file.id;
    record.folderId = file.folderId;
    record.rev = file.storageRevision ?? record.rev;
    record.checksum = checksum;
    record.size = info.size;
    record.mtimeMs = info.mtimeMs;
    record.usedAt = this.now();
    delete record.pending;
    delete record.sent;
    this.warned.delete(record.path);
  }

  /**
   * Changed on the server too: this save becomes a copy beside it, in the
   * folder it is in now, and the copy is what this file saves to next.
   */
  private async keepBoth(
    api: Api,
    record: OpenRecord,
    body: Buffer,
    checksum: string,
    info: { size: number; mtimeMs: number },
    parentId: string | null | undefined,
  ) {
    const pending = record.pending!;
    pending.copy ??= {
      folderId: parentId === undefined ? record.folderId : parentId,
      name: conflictCopyName(
        record.name,
        this.deps.deviceName(),
        new Date(this.now()),
        () => false,
      ),
    };
    await this.persist();
    const copy = await this.upload(
      api,
      record,
      body,
      checksum,
      info,
      pending.copy,
    );
    this.deps.notify(
      "Saved as a copy",
      `${record.name} changed in Staaash while it was open here. Your version is saved ${
        copy.folderId === pending.copy.folderId
          ? "next to it"
          : "in Files, since its folder is gone,"
      } as ${copy.name}.`,
    );
  }

  /**
   * A new file already chosen is sent again as it was, even if the file was
   * deleted or restored since, so its key never meets another request.
   */
  private async resend(
    api: Api,
    record: OpenRecord,
    body: Buffer,
    checksum: string,
    info: { size: number; mtimeMs: number },
  ) {
    if (record.pending?.copy?.again)
      return this.saveAgain(api, record, body, checksum, info);
    if (await this.movedIntoLocked(api, record)) return false;
    await this.keepBoth(api, record, body, checksum, info, undefined);
    return true;
  }

  /** In Locked now: never saved outside it, and never cleaned up while unsent. */
  private async movedIntoLocked(api: Api, record: OpenRecord) {
    const { ids } = await api.lockedIds([record.fileId]);
    if (!ids.includes(record.fileId)) return false;
    record.lockedAway = true;
    this.deps.notify(
      "Moved into Locked",
      `${record.name} went into Locked, so your changes stay on this computer in the open files folder.`,
    );
    return true;
  }

  /** Gone from the server: saved again where it was, or in Files when that folder is gone too. Never out of Locked. */
  private async saveAgain(
    api: Api,
    record: OpenRecord,
    body: Buffer,
    checksum: string,
    info: { size: number; mtimeMs: number },
  ) {
    if (await this.movedIntoLocked(api, record)) return false;
    const pending = record.pending!;
    pending.copy ??= {
      folderId: record.folderId,
      name: record.name,
      again: true,
    };
    await this.persist();
    const copy = await this.upload(
      api,
      record,
      body,
      checksum,
      info,
      pending.copy,
    );
    this.deps.notify(
      "Saved again",
      `${record.name} was deleted in Staaash while it was open here. Your version is saved as ${copy.name}.`,
    );
    return true;
  }

  /** A new file from this copy's bytes; a null folder, or one that is gone, means Files. */
  private async upload(
    api: Api,
    record: OpenRecord,
    body: Buffer,
    checksum: string,
    info: { size: number; mtimeMs: number },
    target: { folderId: string | null; name: string },
  ): Promise<{ name: string; folderId: string | null }> {
    const folderId =
      target.folderId ??
      (await api.folders()).folders.find((folder) => folder.isFilesRoot)?.id;
    if (!folderId) throw new Error("Files couldn't be found on the server.");
    const copy = await api
      .uploadSmall(
        {
          folderId,
          name: target.name,
          checksum,
          modifiedAt: this.now(),
          replace: null,
          safeRename: true,
          idempotencyKey: `${record.pending?.key ?? randomUUID()}:${folderId}`,
        },
        body,
        () => {},
      )
      .catch((error: unknown) => {
        if (target.folderId === null || !isApiError(error, 404)) throw error;
        return null;
      });
    // Its folder went too. The new file then stays headed to Files on a
    // retry, under the same key, even if the folder comes back.
    if (!copy) {
      const files = { ...target, folderId: null };
      if (record.pending?.copy) {
        record.pending.copy = files;
        await this.persist();
      }
      return this.upload(api, record, body, checksum, info, files);
    }
    this.matched(record, copy, checksum, info);
    return copy;
  }

  /** Grown past what one request takes: kept here and said once, until it is smaller again. */
  private tooBig(record: OpenRecord) {
    const key = `${record.path}:too big`;
    if (!this.warned.has(key)) {
      this.warned.add(key);
      this.deps.notify(
        "Too big to save to Staaash",
        `${record.name} is now over ${OPEN_MAX_LABEL}, too big to save from this computer. Your changes stay in the open files folder. Upload it in the browser instead.`,
      );
    }
    return false;
  }

  private failed(record: OpenRecord, error: unknown) {
    this.deps.log("saving an open file", error);
    // Signed out meanwhile: the sign-out says what stayed unsent.
    if (this.closed) return;
    const kind = error instanceof ApiError ? String(error.status) : "offline";
    const key = `${record.path}:${kind}`;
    if (this.warned.has(key)) return;
    this.warned.add(key);
    this.deps.notify(
      "Couldn't save to Staaash yet",
      `${record.name}: ${this.problem(error)} Your changes are safe on this computer, and it tries again every minute.`,
    );
  }

  /** Sends what changed, and deletes copies the server has had unchanged for a week. */
  async sweep() {
    if (!(await this.ready())) return;
    // A snapshot, since removing a copy drops its record.
    for (const record of Array.from(this.records.values())) {
      this.watch(record.path);
      const due = () => this.now() - record.usedAt >= KEEP_SAVED_MS;
      if (due()) await this.removeIfSent(record, due);
      else await this.check(record);
    }
  }

  /** Deletes every copy the server already has. Copies with unsent changes stay. */
  async clear() {
    if (this.closed || !(await this.ready())) return this.info();
    for (const record of Array.from(this.records.values()))
      await this.removeIfSent(record, () => true);
    return this.info();
  }

  /**
   * The open files folder, made again if it was deleted. Never made when what
   * holds it is missing, such as an unplugged drive: its copies would then
   * look deleted and lose their records.
   */
  async ensureFolder() {
    const folder = this.deps.folder();
    await mkdir(folder).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "EEXIST") return;
      if (error.code !== "ENOENT") throw error;
      throw new Error(
        `${folder} can't be reached. Connect its drive, or pick another folder in Settings.`,
      );
    });
    return folder;
  }

  /**
   * Folders holding copies of any account on this computer, which a synced
   * folder must stay out of: another account's unsent copies stay where they
   * are. Fails when a list can't be read.
   */
  async folders() {
    await this.load();
    const own = this.deps.recordsFile();
    const copies = [...this.records.keys()];
    const dir = own && path.dirname(own);
    const names = dir
      ? await readdir(dir).catch((error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT") return [];
          throw error;
        })
      : [];
    for (const name of names) {
      const file = path.join(dir!, name);
      if (!name.endsWith(".json") || file === own) continue;
      const text = await readFile(file, "utf8");
      try {
        copies.push(...(JSON.parse(text) as OpenRecord[]).map((r) => r.path));
      } catch (error) {
        // Its own account can't use it either, and sets it aside on load.
        this.deps.log("reading open files", error);
      }
    }
    return [
      this.deps.folder(),
      ...new Set(copies.map((file) => path.dirname(file))),
    ];
  }

  /**
   * Office and LibreOffice leave a lock file beside a document they have
   * open. Deleting it then would lose the next save, which nothing watches.
   */
  private async inUse(record: OpenRecord) {
    const dir = path.dirname(record.path);
    const name = path.basename(record.path);
    const locks = [
      `.~lock.${name}#`,
      `~$${name}`,
      `~$${name.slice(1)}`,
      `~$${name.slice(2)}`,
    ];
    for (const lock of locks) {
      if (await exists(path.join(dir, lock))) return true;
    }
    return false;
  }

  private async remove(record: OpenRecord) {
    if (await this.inUse(record)) return false;
    // A program can still write between the check and now.
    const info = await stat(record.path).catch(() => null);
    if (info && (info.size !== record.size || info.mtimeMs !== record.mtimeMs))
      return false;
    try {
      // Nothing can rule out a program writing right now, so the copy stays
      // in the computer's trash rather than being deleted.
      await this.deps.trash(record.path);
    } catch (error) {
      // Still open in a program on Windows; the next sweep tries again.
      this.deps.log("deleting an open file", error);
      return false;
    }
    this.records.delete(record.path);
    this.announced.delete(record.path);
    await this.persist();
    return true;
  }

  /** Matches what the server last confirmed, by size and modified time. */
  private async clean(record: OpenRecord) {
    if (record.pending || record.lockedAway) return false;
    const info = await stat(record.path).catch(() => null);
    return info?.size === record.size && info.mtimeMs === record.mtimeMs;
  }

  async info(): Promise<OpenFilesInfo> {
    await this.ready();
    let bytes = 0;
    let files = 0;
    let unsent = 0;
    for (const record of this.records.values()) {
      const info = await stat(record.path).catch(() => null);
      if (!info) continue;
      files += 1;
      bytes += info.size;
      if (
        record.pending ||
        info.size !== record.size ||
        info.mtimeMs !== record.mtimeMs
      )
        unsent += 1;
    }
    return { folder: this.deps.folder(), bytes, files, unsent };
  }

  /**
   * Before a sign-out: copies the server has go. Copies with unsent changes
   * stay on disk and in this account's records, and go up when it signs in
   * again. Another account never sends them.
   */
  async reset() {
    this.closed = true;
    // A save cut off here keeps its key, and resends with it at the next sign-in.
    this.session.abort();
    this.stop();
    // An open already under way finishes in this account first.
    await this.opening;
    // Records that couldn't be read stay on disk as they are.
    if (await this.ready()) {
      // No server call, so a server that never answers can't hold up a sign-out.
      for (const record of Array.from(this.records.values()))
        await this.onCopy(
          record,
          async () => (await this.clean(record)) && this.remove(record),
        );
      await this.persist();
      await this.writing;
    }
    const { unsent } = await this.info();
    this.records.clear();
    this.loaded = null;
    this.announced.clear();
    this.warned.clear();
    if (unsent)
      this.deps.notify(
        "Some opened files weren't saved to Staaash",
        `${unsent} file${unsent === 1 ? " still has" : "s still have"} changes the server doesn't have. They stay in ${this.deps.folder()} and go up when you sign in to this account again.`,
      );
  }
}
