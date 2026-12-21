import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import {
  appendFile,
  copyFile,
  cp,
  mkdir,
  readFile,
  readdir,
  rename,
  rm,
  rmdir,
  stat,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  app,
  dialog,
  ipcMain,
  nativeTheme,
  Notification,
  powerMonitor,
  shell,
  utilityProcess,
  type UtilityProcess,
} from "electron";

import { ApiError, createApi, fetchVersion } from "../engine/api";
import { localPath } from "../engine/local";
import type { SyncLog } from "../engine/log";
import { SYNC_LOG_NAME, createSyncLog } from "../engine/log";
import { createIgnore } from "../engine/names";
import { freeBytes } from "../engine/transfer";
import type {
  AppState,
  EngineAnswer,
  EngineCommand,
  EngineEvent,
  EngineQuestion,
  EngineStatus,
  OpenFilesInfo,
  PairEdit,
  Settings,
  SyncPair,
} from "../shared/types";
import { OPEN_FILES_PAIR } from "../shared/types";
import { FIRST_SYNC_SERVER, newer, wantsCandidates } from "../shared/version";
import { signInWithBrowser, signOutDevice, webSessionUrl } from "./auth";
import {
  accountFolderName,
  isOpenLink,
  parseOpenLink,
  runsCode,
} from "./open-link";
import { editPairs } from "./pair-edit";
import { loadSettings, loadToken, saveSettings, saveToken } from "./settings";
import {
  foldersOverlap,
  installLinuxMenuEntry,
  pointLinuxEntriesAt,
  removeOldUpdateCache,
  otherSyncAppWarning,
  setStartAtLogin,
} from "./system";
import { createTray } from "./tray";
import { startUpdates, type UpdateState } from "./updates";
import {
  addZoomShortcut,
  anyWindowOpen,
  browserDownloads,
  localWindows,
  openAppWindow,
  openMainWindow,
  resetAppWindow,
  takeCommand,
} from "./windows";

if (!app.requestSingleInstanceLock()) app.exit(0);

/** Links that arrive before the app is ready, from macOS or the first launch. */
let earlyLinks: string[] | null = process.argv.filter(isOpenLink);

let settings = loadSettings();
// Loaded once the app is ready; the keychain is not readable before.
let token: string | null = null;
let avatarUrl: string | null = null;
let accountRevision = 0;
let profileRequest: {
  token: string;
  serverUrl: string;
  promise: Promise<void>;
} | null = null;
let status: EngineStatus | null = null;
let versionProblem: AppState["versionProblem"] = null;
let serverVersion: string | null = null;
let update: UpdateState | null = null;
let engine: UtilityProcess | null = null;
let quitting = false;
let resumeTimer: NodeJS.Timeout | null = null;
let lastUsed = Date.now();
const markUsed = () => {
  lastUsed = Date.now();
};
/** Files opening from a drive link, which needs no window. */
let opening = 0;

const dataDir = () => path.join(app.getPath("userData"), "sync");
const openFilesRoot = () =>
  settings.openFilesPath ?? path.join(app.getPath("userData"), "Open files");
/** Each account has its own folder, so one never syncs another's copies. */
const openFilesDir = () =>
  path.join(
    openFilesRoot(),
    accountFolderName(settings.email ?? "", settings.serverUrl ?? ""),
  );
type Account = { serverUrl: string | null; email: string | null };
/** An account's sync records while it is signed out with opened files kept. */
const keptDir = ({ serverUrl, email }: Account) =>
  path.join(
    app.getPath("userData"),
    "kept",
    createHash("sha256")
      .update(`${serverUrl}\n${email}`)
      .digest("hex")
      .slice(0, 16),
  );
const MOVING = ".moving";
const SYNC_DB = ["sync.db", "sync.db-wal", "sync.db-shm"];
const moveSyncDb = async (
  from: string,
  to: string,
  move: (from: string, to: string) => Promise<void> = rename,
) => {
  await mkdir(to, { recursive: true });
  for (const name of SYNC_DB)
    await move(path.join(from, name), path.join(to, name)).catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
      },
    );
};
let syncLog: SyncLog | null = null;
/** The engine's log, for what only the main process sees. */
const mainLog: SyncLog = (stage, error) => {
  syncLog ??= createSyncLog(
    path.join(dataDir(), SYNC_LOG_NAME),
    app.getVersion(),
  );
  syncLog(stage, error);
};

const state = (): AppState => ({
  appVersion: app.getVersion(),
  settings,
  signedIn: Boolean(token && settings.serverUrl),
  avatarUrl,
  serverVersion,
  status,
  versionProblem,
  update,
});

let tray: ReturnType<typeof createTray> | null = null;
const publish = () => {
  const current = state();
  tray?.update(current);
  for (const window of localWindows()) {
    window.webContents.send("state", current);
  }
};

const refreshProfile = () => {
  if (!token || !settings.serverUrl) return Promise.resolve();
  if (
    profileRequest?.token === token &&
    profileRequest.serverUrl === settings.serverUrl
  )
    return profileRequest.promise;
  const revision = accountRevision;
  const deviceToken = token;
  const serverUrl = settings.serverUrl;
  const request = createApi(serverUrl, deviceToken, AbortSignal.timeout(10_000))
    .session()
    .then((session) => {
      if (
        revision !== accountRevision ||
        deviceToken !== token ||
        serverUrl !== settings.serverUrl
      )
        return;
      avatarUrl = session.user.avatarUrl;
      publish();
    })
    // A cosmetic refresh must keep the last photo and leave sync alone offline.
    .catch(() => {})
    .finally(() => {
      if (profileRequest?.promise === request) profileRequest = null;
    });
  profileRequest = { token: deviceToken, serverUrl, promise: request };
  return request;
};

const notify = (title: string, body: string) => {
  if (Notification.isSupported()) new Notification({ title, body }).show();
};

const send = (command: EngineCommand) => engine?.postMessage(command);

const paused = () => {
  const until = settings.pausedUntil;
  return until === 0 || (until !== null && until > Date.now());
};

/** The synced folders, and the one for opened files once there is one. */
const enginePairs = (): SyncPair[] =>
  // Mid-move, the folder may be in neither place yet.
  settings.filesRootId && !settings.openFilesMove
    ? [
        ...settings.pairs,
        {
          id: OPEN_FILES_PAIR,
          localPath: openFilesDir(),
          remoteFolderId: settings.filesRootId,
          remoteLabel: "Open files",
          mode: "two-way",
          opened: true,
        },
      ]
    : settings.pairs;

const configureEngine = () => {
  if (!token || !settings.serverUrl || versionProblem) return;
  send({
    type: "configure",
    config: {
      serverUrl: settings.serverUrl,
      token,
      deviceName: settings.deviceName,
      pairs: enginePairs(),
      ignore: settings.ignore,
      minFreeBytes: settings.minFreeBytes,
      uploadLimitKBps: settings.uploadLimitKBps,
      downloadLimitKBps: settings.downloadLimitKBps,
      filesAtOnce: settings.filesAtOnce,
      paused: paused(),
    },
  });
};

// Longer delays fire at once, so a long pause wakes up and waits again.
const LONGEST_TIMER = 2 ** 31 - 1;
const armResumeTimer = () => {
  if (resumeTimer) clearTimeout(resumeTimer);
  const until = settings.pausedUntil;
  if (!until) return;
  const left = until - Date.now();
  resumeTimer = setTimeout(
    () => {
      if (left > LONGEST_TIMER) armResumeTimer();
      else void serial(() => updateSettings({ pausedUntil: null }));
    },
    Math.max(0, Math.min(left, LONGEST_TIMER)),
  );
};

const updateSettings = async (patch: Partial<Settings>) => {
  settings = { ...settings, ...patch };
  // Window buttons, menus and macOS window frames follow it.
  if (nativeTheme.themeSource !== settings.theme)
    nativeTheme.themeSource = settings.theme;
  await saveSettings(settings);
  armResumeTimer();
  configureEngine();
  publish();
  tray?.rebuild();
};

/** Starts the engine process, and starts it again if it ever crashes. */
const startEngine = () => {
  const child = utilityProcess.fork(
    path.join(__dirname, "../engine/index.cjs"),
    [dataDir(), app.getVersion()],
    {
      serviceName: "Staaash sync",
    },
  );
  engine = child;
  child.on("message", (event: EngineEvent) => {
    switch (event.type) {
      case "status":
        status = event.status;
        // A pass runs every minute; only one that moves files is use.
        if (status.state === "syncing" && status.pendingFiles) markUsed();
        publish();
        return;
      case "notify":
        notify(event.title, event.body);
        return;
      case "answer":
        answers.get(event.requestId)?.(event.answer);
        answers.delete(event.requestId);
        return;
      case "trash":
        void shell
          .trashItem(event.path)
          .then(() => null)
          .catch((error: Error) => error.message)
          .then((error) =>
            send({ type: "trashed", requestId: event.requestId, error }),
          );
        return;
      case "app-too-old":
        void serial(async () => {
          if (engine !== child || versionProblem || !settings.serverUrl) return;
          if (await checkVersions(settings.serverUrl))
            notify(
              "Update Staaash",
              "Your server needs a newer version of this app. Open Staaash to update it.",
            );
        });
        return;
      case "signed-out":
        // A stale engine's sign-out must not end the account that replaced it.
        void serial(async () => {
          if (engine === child)
            await signedOut(
              "This device was signed out. Sign in again to keep syncing.",
            );
        });
        return;
    }
  });
  child.on("exit", () => {
    // Questions this run never answered get no answer.
    for (const [requestId, answer] of answers) {
      if (asked.get(requestId) !== child) continue;
      answer(null);
      answers.delete(requestId);
      asked.delete(requestId);
    }
    // Only a crash restarts it; stopEngine clears `engine` first.
    if (engine !== child) return;
    engine = null;
    if (!quitting)
      setTimeout(() => {
        if (engine || quitting) return;
        startEngine();
        configureEngine();
      }, 2000);
  });
};

/**
 * Asks the engine to finish the action in flight and close its database,
 * and kills it if that takes too long. What a kill interrupts, the next run
 * finds and repairs, so the wait only saves work.
 */
const stopEngine = async (cancelUploads = false) => {
  const child = engine;
  engine = null;
  if (!child) return;
  const exited = new Promise((resolve) => child.once("exit", resolve));
  child.postMessage({ type: "stop", cancelUploads } satisfies EngineCommand);
  const timer = setTimeout(() => {
    mainLog("stopping the sync engine", "it did not stop within 10 seconds");
    child.kill();
  }, 10_000);
  await exited;
  clearTimeout(timer);
};

let nextRequest = 0;
const answers = new Map<number, (answer: EngineAnswer | null) => void>();
const asked = new Map<number, UtilityProcess>();
/** The engine's answer; null when no engine runs or it stops first. */
const ask = <T extends EngineAnswer>(question: EngineQuestion) =>
  new Promise<T | null>((resolve) => {
    const child = engine;
    if (!child) return resolve(null);
    const requestId = (nextRequest += 1);
    answers.set(requestId, (answer) => {
      asked.delete(requestId);
      resolve(answer as T | null);
    });
    asked.set(requestId, child);
    child.postMessage({ ...question, requestId } satisfies EngineCommand);
  });

/**
 * The open files folder, made when missing, and the account's Files folder
 * on the server that it mirrors.
 */
const ensureOpenFiles = async () => {
  if (!token || !settings.serverUrl) throw new Error("Sign in first.");
  const problem = await serial(openFilesProblem);
  if (problem) throw new Error(problem);
  await makeAccountFolder();
  if (settings.filesRootId) return;
  const revision = accountRevision;
  const { folders } = await createApi(settings.serverUrl, token).folders();
  const root = folders.find((folder) => folder.isFilesRoot);
  if (!root) throw new Error("Your drive has no Files folder.");
  await serial(async () => {
    if (revision !== accountRevision) throw new Error("Sign in first.");
    await updateSettings({ filesRootId: root.id });
  });
};

const openProblem = (error: unknown, from: string) => {
  if (error instanceof ApiError && error.code === "TICKET_INVALID") {
    const here = settings.serverUrl && new URL(settings.serverUrl).origin;
    return from === here
      ? error.message
      : `${error.message} This app is signed in to ${here}, and the link came from ${from}.`;
  }
  if (error instanceof ApiError && error.status === 404)
    return "It's no longer in your drive, or it's in Locked. Locked files open only in the browser.";
  return error instanceof Error ? error.message : String(error);
};

/** Opens the file a staaash://open link names, syncing it first. */
// Each step can stop the open with its own reason.
// fallow-ignore-next-line complexity
const openFromDrive = async (link: string) => {
  const parsed = parseOpenLink(link);
  if (!parsed)
    return notify("Couldn't open the file", "That isn't a Staaash file link.");
  if (!token || !settings.serverUrl || versionProblem) {
    notify("Sign in first", "Sign in to Staaash, then open the file again.");
    return openMainWindow();
  }
  let file;
  try {
    ({ file } = await createApi(
      settings.serverUrl,
      token,
      AbortSignal.timeout(30_000),
    ).openFile(parsed.ticket));
    if (runsCode(file.name))
      return notify(
        `Couldn't open ${file.name}`,
        "It's a program or script. Download it instead if you trust it.",
      );
    await ensureOpenFiles();
  } catch (error) {
    mainLog("opening a file from the drive", error);
    return notify("Couldn't open the file", openProblem(error, parsed.server));
  }
  // Big files take a while to arrive.
  const slow = setTimeout(
    () => notify(`Downloading ${file.name}…`, "It opens when it's here."),
    2000,
  );
  const answer = await ask<{ path: string } | { error: string }>({
    type: "open",
    fileId: file.id,
  }).finally(() => clearTimeout(slow));
  if (!answer || "error" in answer)
    return notify(
      `Couldn't open ${file.name}`,
      answer?.error ?? "Sync stopped. Open the file again.",
    );
  // Renamed on the drive while it synced.
  if (runsCode(answer.path))
    return notify(
      `Couldn't open ${path.basename(answer.path)}`,
      "It's a program or script now. Download it instead if you trust it.",
    );
  const failed = await shell.openPath(answer.path);
  if (failed) notify(`Couldn't open ${file.name}`, failed);
};

/** A staaash://open link from the browser, the drive window or the OS. */
const openLink = (link: string) => {
  if (earlyLinks) earlyLinks.push(link);
  else {
    opening += 1;
    void openFromDrive(link).finally(() => {
      opening -= 1;
      markUsed();
    });
  }
};

/**
 * Closes the account's opened files before it signs out. Answers how many
 * stay because the drive lacks their changes; null when the engine can't say.
 */
const closeOpenedFiles = async () => {
  if (!settings.filesRootId) return 0;
  const kept = await ask<number>({ type: "close-opened", before: Infinity });
  if (kept)
    notify(
      "Some opened files weren't sent",
      `${kept} file${kept === 1 ? " has" : "s have"} changes your drive doesn't have yet. They stay in ${openFilesDir()} and sync when you sign in to this account again.`,
    );
  return kept;
};

const openFilesInfo = async (): Promise<OpenFilesInfo> => ({
  ...((await ask<OpenFilesInfo>({ type: "opened-info" })) ?? {
    files: 0,
    bytes: 0,
    unsent: 0,
  }),
  folder: openFilesDir(),
});

let queue: Promise<unknown> = Promise.resolve();
/**
 * Sign-in, sign-out and settings changes run one at a time, in the order
 * they came: each reads and replaces the account, the pairs and the engine.
 */
const serial = <T>(work: () => Promise<T>) => {
  const run = queue.then(work);
  queue = run.catch(() => {}).then(markUsed);
  return run;
};

/**
 * Forgets the account and everything the engine knew about it. With opened
 * files kept, its records wait for its next sign-in. Answers the Files
 * folder of the account signing in when its records came back.
 */
// Leaving and the next account each have a step.
// fallow-ignore-next-line complexity
const resetAccount = async (
  next: Account | null = null,
  kept?: number | null,
) => {
  // Read first, so an unreadable record stops the sign-in before any change.
  let saved = next
    ? await readFile(path.join(keptDir(next), "root.json"), "utf8").then(
        (text) => JSON.parse(text) as { filesRootId: string },
        (error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT") return null;
          throw error;
        },
      )
    : null;
  if (kept === undefined) kept = await closeOpenedFiles();
  const leaving = {
    serverUrl: settings.serverUrl,
    email: settings.email,
    filesRootId: settings.filesRootId,
  };
  resetAppWindow();
  accountRevision += 1;
  profileRequest = null;
  avatarUrl = null;
  await stopEngine();
  // Copies with changes the drive lacks, or an engine that couldn't say.
  if (leaving.filesRootId && kept !== 0) {
    const dir = keptDir(leaving);
    // First, so records found later always say whose they are.
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, "root.json"), JSON.stringify(leaving));
    await moveSyncDb(dataDir(), dir);
    // The same account signing in again gets them straight back.
    if (next && keptDir(next) === dir)
      saved = { filesRootId: leaving.filesRootId };
  }
  // The log stays, so a problem from before a sign-out can still be traced.
  // Only a missing folder is empty; any other error stops the sign-out, so a
  // later account never syncs against this one's records.
  const entries = await readdir(dataDir()).catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return [];
      throw error;
    },
  );
  for (const entry of entries) {
    if (entry.startsWith(SYNC_LOG_NAME)) continue;
    await rm(path.join(dataDir(), entry), { recursive: true, force: true });
  }
  // Copied: the kept records go only once the sign-in is saved.
  if (next && saved) await moveSyncDb(keptDir(next), dataDir(), copyFile);
  token = null;
  status = null;
  versionProblem = null;
  serverVersion = null;
  await saveToken(null);
  startEngine();
  return saved?.filesRootId ?? null;
};

const signedOut = async (message: string | null, kept?: number | null) => {
  await resetAccount(null, kept);
  await updateSettings({
    email: null,
    pairs: [],
    setupSkipped: false,
    filesRootId: null,
  });
  if (message) notify("Signed out", message);
  openMainWindow();
};

/** Whether this app and the server can work together. Offline is not a problem. */
const checkVersions = async (serverUrl: string) => {
  try {
    const versions = await fetchVersion(serverUrl);
    serverVersion = versions.version;
    // A development build carries the repository version, not a release one.
    versionProblem =
      app.isPackaged && newer(versions.minClientVersion, app.getVersion())
        ? {
            side: "app",
            serverVersion: versions.version,
            needed: versions.minClientVersion,
          }
        : null;
    // Checks now, not in up to 6 hours, so an app the server turns away
    // has its update ready soon.
    updates?.setReleaseCandidates(
      wantsCandidates(settings.updateChannel, app.getVersion(), serverVersion),
    );
  } catch (error) {
    const status = (error as { status?: number }).status;
    // Servers from before sync have no /api/version.
    versionProblem =
      status === 404
        ? { side: "server", serverVersion: "older", needed: FIRST_SYNC_SERVER }
        : versionProblem;
  }
  publish();
  return versionProblem;
};

const normalizeServer = (input: string) => {
  const trimmed = input.trim().replace(/\/+$/, "");
  const url = new URL(
    /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`,
  );
  return url.origin;
};

/** Every folder on the server, with the size of what is inside each. */
// Sizes add up every file into each ancestor folder.
// fallow-ignore-next-line complexity
const serverFolders = async () => {
  if (!token || !settings.serverUrl) return { error: "Not signed in." };
  const api = createApi(settings.serverUrl, token);
  const { folders } = await api.folders();
  const parents = new Map(
    folders.map((folder) => [folder.id, folder.parentId]),
  );
  const sizes = new Map<string, number>();
  let cursor: string | null = null;
  do {
    const page = await api.snapshot(null, cursor);
    for (const item of page.items) {
      if (item.type !== "file") continue;
      for (let id = item.parentId; id; id = parents.get(id) ?? null) {
        sizes.set(id, (sizes.get(id) ?? 0) + (item.sizeBytes ?? 0));
      }
    }
    cursor = page.next;
  } while (cursor);
  return {
    folders: folders.map((folder) => ({
      id: folder.id,
      parentId: folder.parentId,
      name: folder.name,
      pathLabel: folder.pathLabel,
      isFilesRoot: folder.isFilesRoot,
      size: sizes.get(folder.id) ?? 0,
    })),
    homeDir: os.homedir(),
    freeBytes: await freeBytes(os.homedir()),
  };
};

/** Pairs never overlap on either side, and never cover the app's own data. */
// Each rule names the pair it rejects.
// fallow-ignore-next-line complexity
const checkPairs = async (pairs: SyncPair[]) => {
  if (!token || !settings.serverUrl) return "Not signed in.";
  for (const [index, pair] of pairs.entries()) {
    if (!path.isAbsolute(pair.localPath)) {
      return `${pair.localPath} is not a full path. Pick another folder.`;
    }
    if (foldersOverlap(pair.localPath, app.getPath("userData"))) {
      return `${pair.localPath} holds Staaash's own data. Pick another folder.`;
    }
    if (foldersOverlap(pair.localPath, openFilesRoot())) {
      return `${pair.localPath} holds files opened from the drive. Pick another folder, or move those in Settings.`;
    }
    for (const other of pairs.slice(index + 1)) {
      if (foldersOverlap(pair.localPath, other.localPath)) {
        return `${pair.localPath} and ${other.localPath} overlap. Each folder can only sync once.`;
      }
    }
  }
  const { folders } = await createApi(settings.serverUrl, token).folders();
  const parents = new Map(
    folders.map((folder) => [folder.id, folder.parentId]),
  );
  const ancestors = (id: string) => {
    const chain = new Set<string>();
    for (
      let current: string | null = id;
      current;
      current = parents.get(current) ?? null
    ) {
      chain.add(current);
    }
    return chain;
  };
  // A pair may sit inside another only in a folder the other leaves out.
  const inside = (inner: SyncPair, outer: SyncPair) => {
    const chain = ancestors(inner.remoteFolderId);
    return (
      chain.has(outer.remoteFolderId) &&
      !outer.skipFolders?.some((folder) => chain.has(folder.id))
    );
  };
  for (const [index, pair] of pairs.entries()) {
    for (const other of pairs.slice(index + 1)) {
      if (inside(pair, other) || inside(other, pair)) {
        return `${pair.remoteLabel} and ${other.remoteLabel} overlap on the server. Each folder can only sync once.`;
      }
    }
  }
  return null;
};

const handle = <T extends unknown[], R>(
  channel: string,
  run: (...args: T) => R | Promise<R>,
) => ipcMain.handle(channel, (_event, ...args) => run(...(args as T)));

const openStaaash = async () => {
  const serverUrl = settings.serverUrl;
  const deviceToken = token;
  if (!serverUrl || !deviceToken) return { error: "Sign in first." };
  try {
    await openAppWindow(
      serverUrl,
      () => webSessionUrl(serverUrl, deviceToken),
      openLink,
    );
    return { error: null };
  } catch (error) {
    return { error: (error as Error).message };
  }
};

const openFolder = async (pairId: string, rel?: string) => {
  const pair = enginePairs().find((each) => each.id === pairId);
  if (!pair) return;
  if (rel) shell.showItemInFolder(path.join(pair.localPath, ...rel.split("/")));
  else await shell.openPath(pair.localPath);
};

const openSyncLog = async () => {
  await mkdir(dataDir(), { recursive: true });
  const file = path.join(dataDir(), SYNC_LOG_NAME);
  // Empty until something goes wrong; the button still has to open something.
  await appendFile(file, "");
  // Not every computer has an app for .log files.
  if (await shell.openPath(file)) shell.showItemInFolder(file);
};

// Ten years is far past any real pause, and keeps the date valid.
const LONGEST_PAUSE_MINUTES = 10 * 365 * 24 * 60;

const pause = (minutes: number | null) => {
  if (minutes !== null && !(minutes >= 0)) return Promise.resolve();
  return updateSettings({
    pausedUntil:
      minutes === null
        ? null
        : minutes === 0
          ? 0
          : Date.now() + Math.min(minutes, LONGEST_PAUSE_MINUTES) * 60_000,
  });
};

const savePairs = async (pairs: SyncPair[]) => {
  try {
    const problem = await checkPairs(pairs);
    if (problem) return { error: problem };
    // Only a new pair's folder is made. A known pair's missing folder may be
    // an unplugged drive, and an empty folder there would read as deleted.
    const known = new Set(settings.pairs.map((pair) => pair.id));
    for (const pair of pairs) {
      if (!known.has(pair.id) && !existsSync(pair.localPath))
        await mkdir(pair.localPath, { recursive: true });
    }
    await updateSettings({ pairs });
    return { error: null };
  } catch (error) {
    return { error: (error as Error).message };
  }
};

const showOpenFiles = async () => {
  try {
    const missing = placeMissing();
    if (missing) throw new Error(missing);
    await makeAccountFolder();
    const failed = await shell.openPath(openFilesDir());
    if (failed) throw new Error(failed);
  } catch (error) {
    notify("Couldn't show opened files", (error as Error).message);
  }
};

/** A rename, or on another disk a copy and the old one to the trash. */
/** Each file's size and change time, to tell whether a folder changed. */
const fingerprint = async (folder: string) => {
  const files = (
    await readdir(folder, { recursive: true, withFileTypes: true })
  ).filter((entry) => entry.isFile());
  const lines = await Promise.all(
    files.map(async (entry) => {
      const file = path.join(entry.parentPath, entry.name);
      const { size, mtimeMs } = await stat(file);
      return `${file} ${size} ${mtimeMs}`;
    }),
  );
  return lines.sort().join("\n");
};

const moveFolder = async (from: string, to: string) => {
  try {
    await rename(from, to);
    return;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EXDEV") throw error;
  }
  // Under another name first, so `to` only ever holds a whole copy.
  const part = `${to}${MOVING}`;
  try {
    await rm(part, { recursive: true, force: true });
    const before = await fingerprint(from);
    await cp(from, part, { recursive: true, preserveTimestamps: true });
    // A save during the copy would otherwise go to the trash with `from`.
    if ((await fingerprint(from)) !== before)
      throw new Error("A file changed while it was moving. Try again.");
    await rename(part, to);
  } catch (error) {
    await rm(part, { recursive: true, force: true });
    throw error;
  }
  // The copies are all in the new place; old ones left behind lose nothing.
  await shell
    .trashItem(from)
    .catch((error: unknown) => mainLog("trashing the old open files", error));
};

/** The account folders in a place for open files, without half copies. */
const accountFolders = async (root: string) =>
  (
    await readdir(root).catch((error: NodeJS.ErrnoException) => {
      // Only the app's own place may never have been made.
      if (error.code === "ENOENT" && !settings.openFilesPath) return [];
      throw error;
    })
  ).filter((name) => !name.endsWith(MOVING));

/**
 * A sign-out that stopped after moving its records leaves the account
 * signed in without them: they go back before the engine starts.
 */
const recoverSignOut = async () => {
  if (!token || !settings.serverUrl || !settings.email) return;
  const dir = keptDir({ serverUrl: settings.serverUrl, email: settings.email });
  if (
    !existsSync(path.join(dir, "root.json")) ||
    existsSync(path.join(dataDir(), SYNC_DB[0]))
  )
    return;
  await moveSyncDb(dir, dataDir(), copyFile);
  await rm(dir, { recursive: true, force: true });
};

/** Finishes an earlier move and checks the place is there; answers why not. */
const openFilesProblem = async () => {
  try {
    await finishOpenFilesMove();
  } catch (error) {
    return `Couldn't finish moving the open files folder: ${(error as Error).message}`;
  }
  return placeMissing();
};

/**
 * Only the app's own place is made with its parents: a picked place that
 * vanished after the check fails here instead of being made again.
 */
const makeAccountFolder = () =>
  mkdir(openFilesDir(), { recursive: !settings.openFilesPath }).catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code !== "EEXIST") throw error;
    },
  );

/**
 * A place picked on a drive that is unplugged: a new folder there would read
 * as every copy deleted, and a move would leave the copies behind.
 */
const placeMissing = () =>
  settings.openFilesPath && !existsSync(settings.openFilesPath)
    ? `${settings.openFilesPath} is missing. Reconnect it, then try again.`
    : null;

/** Finishes a Change… that a crash or a failed undo left half done. */
const finishOpenFilesMove = async () => {
  const pending = settings.openFilesMove;
  if (!pending) return;
  // Not recursive: a place on an unplugged drive stays missing.
  await mkdir(pending.to).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "EEXIST") throw error;
  });
  // Saved only with something to move, so a missing old place is an
  // unplugged drive: the move waits for it.
  const names = (await readdir(pending.from)).filter(
    (name) => !name.endsWith(MOVING),
  );
  // A name in both places is a whole copy whose original wasn't trashed.
  for (const name of names)
    if (!existsSync(path.join(pending.to, name)))
      await moveFolder(
        path.join(pending.from, name),
        path.join(pending.to, name),
      );
  await updateSettings({ openFilesPath: pending.to, openFilesMove: null });
};

/**
 * Moves each named folder, or none: folders already moved go back when one
 * fails, so every account's copies stay where the settings say.
 */
const moveAll = async (names: string[], from: string, to: string) => {
  const moved: string[] = [];
  try {
    for (const name of names) {
      await moveFolder(path.join(from, name), path.join(to, name));
      moved.push(name);
    }
  } catch (error) {
    for (const name of moved)
      await moveFolder(path.join(to, name), path.join(from, name)).catch(
        (failed: unknown) => mainLog(`moving ${name} back`, failed),
      );
    throw error;
  }
};

/** Moves every account's folder, with the engine stopped. */
const moveOpenFilesTo = async (
  names: string[],
  from: string,
  folder: string,
) => {
  // Saved first, so a crash mid-move is finished on the next start.
  if (names.length)
    await updateSettings({ openFilesMove: { from, to: folder } });
  try {
    await mkdir(folder, { recursive: true });
    await moveAll(names, from, folder);
    await updateSettings({ openFilesPath: folder, openFilesMove: null });
    return { error: null };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    const reason =
      code === "EBUSY" || code === "EPERM"
        ? "An opened file is still in use. Close it, then try again."
        : (error as Error).message;
    // All back in the old place: nothing moved.
    if (names.every((name) => existsSync(path.join(from, name)))) {
      await rmdir(folder).catch(() => {});
      await updateSettings({ openFilesMove: null });
      return { error: reason };
    }
    return {
      error: `${reason} Some copies already moved. Staaash finishes the move when it starts again or opens a file.`,
    };
  }
};

/**
 * Moves the copies to a new place with sync stopped, so changes not sent
 * yet move along and go out from there.
 */
const moveOpenFiles = async () => {
  const problem = await openFilesProblem();
  if (problem) return { error: problem };
  const result = await dialog.showOpenDialog({
    defaultPath: openFilesRoot(),
    properties: ["openDirectory", "createDirectory"],
  });
  const picked = result.canceled ? null : result.filePaths[0];
  if (!picked) return null;
  // A folder of its own, so a move never takes other files along.
  const folder = path.join(picked, "Staaash open files");
  if (folder === openFilesRoot()) return null;
  if (existsSync(folder))
    return { error: `${folder} already exists. Pick another folder.` };
  const synced = settings.pairs.find((pair) =>
    foldersOverlap(pair.localPath, folder),
  );
  if (synced)
    return {
      error: `${folder} overlaps the synced folder ${synced.localPath}. Pick another folder.`,
    };
  if (
    foldersOverlap(dataDir(), folder) ||
    foldersOverlap(openFilesRoot(), folder)
  )
    return {
      error: `${folder} is inside Staaash's own folders. Pick another folder.`,
    };
  // Every account's folder moves, so copies kept from a sign-out come along.
  const from = openFilesRoot();
  const names = await accountFolders(from).catch(
    (error: Error) => `Couldn't read ${from}: ${error.message}`,
  );
  if (typeof names === "string") return { error: names };
  const taken = names.find((name) => existsSync(path.join(folder, name)));
  if (taken)
    return {
      error: `${path.join(folder, taken)} already exists. Pick another folder.`,
    };
  await stopEngine();
  try {
    return await moveOpenFilesTo(names, from, folder);
  } finally {
    startEngine();
    configureEngine();
  }
};

const clearOpenFiles = async () => {
  await ask({ type: "close-opened", before: Infinity });
  return openFilesInfo();
};

let updates: ReturnType<typeof startUpdates> | null = null;

const registerIpc = () => {
  handle("get-state", state);
  handle("refresh-profile", refreshProfile);
  handle("connect", async (input: string) => {
    let serverUrl;
    try {
      serverUrl = normalizeServer(input);
    } catch {
      return { error: "That doesn't look like a web address." };
    }
    try {
      await fetchVersion(serverUrl);
    } catch (error) {
      return {
        error:
          (error as { status?: number }).status === 404
            ? `This server needs Staaash ${FIRST_SYNC_SERVER} or newer to sync.`
            : "Couldn't reach a Staaash server there. Check the address.",
      };
    }
    try {
      const result = await signInWithBrowser(serverUrl, settings.deviceName);
      await serial(async () => {
        const filesRootId = await resetAccount({
          serverUrl,
          email: result.email,
        });
        token = result.token;
        avatarUrl = result.avatarUrl;
        // Before the settings, which start the engine unless versions clash.
        await checkVersions(serverUrl);
        await updateSettings({
          serverUrl,
          email: result.email,
          pairs: [],
          setupSkipped: false,
          filesRootId,
        });
        // After the new address is on disk: a crash before this restarts
        // signed out, never with this token and the last server's address.
        await saveToken(token);
        await rm(keptDir({ serverUrl, email: result.email }), {
          recursive: true,
          force: true,
        });
      });
      return { error: null };
    } catch (error) {
      return { error: (error as Error).message };
    }
  });
  handle("server-folders", async () => {
    try {
      return await serverFolders();
    } catch (error) {
      return { error: (error as Error).message };
    }
  });
  handle("choose-folder", async (defaultPath: string) => {
    const result = await dialog.showOpenDialog({
      defaultPath,
      properties: ["openDirectory", "createDirectory"],
    });
    return result.canceled ? null : (result.filePaths[0] ?? null);
  });
  handle("folder-warning", (localPath: string) =>
    otherSyncAppWarning(localPath),
  );
  handle("local-folders", async (root: string, rel: string) => {
    const ignore = createIgnore(settings.ignore);
    // A folder that can't be read shows nothing to leave out; sync reports it.
    const dirents = await readdir(localPath(root, rel), {
      withFileTypes: true,
    }).catch(() => []);
    return dirents
      .filter((dirent) => dirent.isDirectory() && !ignore(dirent.name))
      .map((dirent) => dirent.name)
      .sort((a, b) => a.localeCompare(b));
  });
  handle("create-server-folder", async (parentId: string, name: string) => {
    if (!token || !settings.serverUrl) return { error: "Not signed in." };
    try {
      const { folder } = await createApi(
        settings.serverUrl,
        token,
      ).createFolder(parentId, name);
      return {
        folder: {
          id: folder.id,
          parentId,
          name: folder.name,
          pathLabel: folder.name,
          isFilesRoot: false,
          size: 0,
        },
      };
    } catch (error) {
      return { error: (error as Error).message };
    }
  });
  handle("save-pairs", (pairs: SyncPair[]) => serial(() => savePairs(pairs)));
  handle("edit-pair", (pairId: string, edit: PairEdit) =>
    serial(async () => {
      if (pairId === OPEN_FILES_PAIR)
        return {
          error:
            "To stop syncing a file you opened, delete its copy in the open files folder.",
        };
      if (!settings.pairs.some((pair) => pair.id === pairId)) {
        return { error: "That folder is no longer synced." };
      }
      try {
        await updateSettings({
          pairs: editPairs(settings.pairs, pairId, edit),
        });
        return { error: null };
      } catch (error) {
        return { error: (error as Error).message };
      }
    }),
  );
  handle("update-settings", (patch: Partial<Settings>) =>
    serial(async () => {
      await updateSettings(patch);
      if (patch.startAtLogin !== undefined)
        await setStartAtLogin(patch.startAtLogin);
      if (patch.updateChannel !== undefined)
        updates?.setReleaseCandidates(
          wantsCandidates(patch.updateChannel, app.getVersion(), serverVersion),
        );
    }),
  );
  handle("pause", (minutes: number | null) => serial(() => pause(minutes)));
  handle("open-staaash", openStaaash);
  handle("open-folder", openFolder);
  handle("open-sync-log", openSyncLog);
  handle("sync-now", () => send({ type: "sync-now" }));
  handle(
    "resolve-conflict",
    (id: number, choice: "keep-server" | "keep-mine") =>
      send({ type: "resolve-conflict", id, choice }),
  );
  handle("resolve-pair", (pairId: string, choice: "download-again" | "apply") =>
    send({ type: "resolve-pair", pairId, choice }),
  );
  handle("take-command", takeCommand);
  handle("open-files-info", openFilesInfo);
  handle("show-open-files", showOpenFiles);
  handle("move-open-files", () => serial(moveOpenFiles));
  handle("clear-open-files", clearOpenFiles);
  handle("install-update", () => updates?.install());
  handle("check-updates", () => updates?.check() ?? "failed");
  handle("sign-out", () =>
    serial(async () => {
      const kept = await closeOpenedFiles();
      // Cancels its unfinished uploads while the token still works.
      await stopEngine(true);
      if (token && settings.serverUrl)
        await signOutDevice(settings.serverUrl, token);
      await signedOut(null, kept);
    }),
  );
  handle("quit", () => app.quit());
};

/** How long a start waits for an update before the app opens without it. */
const START_WAIT_MS = 5000;
/** How long nobody must use the app before an update restarts it. */
const UNUSED_MS = 5 * 60_000;

const unused = () => {
  if (opening || browserDownloads.activeCount) return false;
  // Sync is off until the update, so there is nothing to wait for.
  if (versionProblem?.side === "app") return true;
  if (anyWindowOpen()) markUsed();
  return status?.state !== "syncing" && Date.now() - lastUsed >= UNUSED_MS;
};

const canInstallAlone = () =>
  Boolean(updates?.installAlone && update?.ready) &&
  settings.updateTried?.version !== update?.version;

/** Restarts into the downloaded update. False when the app has to go on as it is. */
const installAlone = async (hidden: () => boolean) => {
  const version = update?.version;
  const install = updates?.installAlone;
  if (!version || !install) return false;
  const running = Boolean(engine);
  await stopEngine();
  // A link may have come in while the engine stopped; its file goes first.
  if (!opening && !earlyLinks?.length) {
    const before = settings.updateTried;
    const tried = { version, hidden: hidden() };
    try {
      // On disk first, so an install that fails never repeats at every start.
      await updateSettings({ updateTried: tried });
      if (await install(tried.hidden)) return true;
      await updateSettings({ updateTried: { version, hidden: false } }).catch(
        () => {},
      );
    } catch (error) {
      settings = { ...settings, updateTried: before };
      mainLog("installing an update", error);
    }
  }
  if (running) {
    startEngine();
    configureEngine();
  }
  return false;
};

const installWhenUnused = () => {
  if (!canInstallAlone() || !unused()) return;
  void serial(async () => {
    if (canInstallAlone() && unused())
      await installAlone(() => !anyWindowOpen());
  });
};

/** Installs an update before the app opens. True when it is restarting. */
const installAtStart = async (hidden: boolean) => {
  if (!updates?.installAlone || earlyLinks?.length) return false;
  const opened = await Promise.race([
    updates.firstCheck.then(() => false),
    new Promise<false>((resolve) =>
      setTimeout(() => resolve(false), START_WAIT_MS),
    ),
    new Promise<true>((resolve) =>
      app.once("browser-window-created", () => resolve(true)),
    ),
  ]);
  // A restart would lose a link that came in while waiting.
  if (opened || earlyLinks?.length || !canInstallAlone()) return false;
  return installAlone(() => hidden);
};

// Windows and Linux start a second copy with the link; it hands it over here.
app.on("second-instance", (_event, argv) => {
  const link = argv.find(isOpenLink);
  if (link) openLink(link);
  else openMainWindow();
});
app.on("open-url", (event, link) => {
  event.preventDefault();
  openLink(link);
});
// A tray app keeps running with every window closed.
app.on("window-all-closed", () => {});
app.on("browser-window-created", markUsed);
app.on("before-quit", (event) => {
  if (browserDownloads.activeCount) {
    event.preventDefault();
    const choice = dialog.showMessageBoxSync({
      type: "question",
      message: "Quit while downloads are running?",
      detail: "Unfinished browser downloads will be cancelled.",
      buttons: ["Keep downloading", "Quit"],
      defaultId: 0,
      cancelId: 0,
    });
    if (choice === 0) return;
    browserDownloads.reset();
    if (!engine) {
      app.quit();
      return;
    }
  }
  if (!engine) return;
  // Let the engine finish its action and close its database first.
  event.preventDefault();
  quitting = true;
  void serial(stopEngine).then(() => app.quit());
});

// Startup: each step depends on what is saved, so each is a branch.
// fallow-ignore-next-line complexity
void app.whenReady().then(async () => {
  app.setAppUserModelId("org.staaash.desktop");
  app.dock?.hide();
  addZoomShortcut();
  // Installers register it too; this keeps it pointing at this copy of the app.
  if (app.isPackaged) app.setAsDefaultProtocolClient("staaash");
  token = loadToken();
  registerIpc();
  browserDownloads.register();
  tray = createTray({
    openWindow: () => openMainWindow(),
    customPause: () => openMainWindow("custom-pause"),
    openStaaash: () => void openStaaash(),
    openFolder: (pairId) => void openFolder(pairId),
    showOpenFiles: () => void showOpenFiles(),
    pause: (minutes) => void serial(() => pause(minutes)),
    openSettings: () => openMainWindow("settings"),
    installUpdate: () => void updates?.install(),
    quit: () => app.quit(),
  });
  updates = startUpdates(
    (next) => {
      update = next;
      publish();
      tray?.rebuild();
    },
    wantsCandidates(settings.updateChannel, app.getVersion(), serverVersion),
    pointLinuxEntriesAt,
  );
  const atLogin =
    process.argv.includes("--hidden") ||
    app.getLoginItemSettings().wasOpenedAtLogin;
  const isSetUp = () =>
    Boolean(token) && (settings.pairs.length > 0 || settings.setupSkipped);
  if (await installAtStart(atLogin && isSetUp())) return;
  setInterval(installWhenUnused, 10_000);
  await recoverSignOut().catch((error: unknown) =>
    mainLog("taking back the records of a stopped sign-out", error),
  );
  startEngine();
  void serial(finishOpenFilesMove).catch((error: unknown) =>
    mainLog("finishing the move of open files", error),
  );
  powerMonitor.on("resume", () => {
    // Time asleep is not time unused; someone just opened the lid.
    markUsed();
    send({ type: "sync-now" });
  });
  if (token && settings.serverUrl) await checkVersions(settings.serverUrl);
  const tried = settings.updateTried;
  // The updater starts the app without --hidden, so its own marks say so.
  const updatedHidden =
    Boolean(tried?.hidden) &&
    tried?.version === app.getVersion() &&
    (process.argv.includes("--updated") ||
      process.env.APPIMAGE_SILENT_INSTALL === "true");
  await updateSettings({ updateTried: tried && { ...tried, hidden: false } });
  await setStartAtLogin(settings.startAtLogin);
  await installLinuxMenuEntry().catch(() => {});
  // The installer that moved the app is still exiting and holds its own file.
  setTimeout(() => void removeOldUpdateCache().catch(() => {}), 60_000);
  const links = earlyLinks ?? [];
  earlyLinks = null;
  for (const link of links) openLink(link);
  const hidden = updatedHidden || ((atLogin || links.length > 0) && isSetUp());
  if (versionProblem || !hidden) openMainWindow();
});
