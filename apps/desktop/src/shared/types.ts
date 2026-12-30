/** Types shared by the main process, the sync engine and the windows. */

import type { Theme } from "@/lib/theme";

/** two-way, server to computer only, or computer to server only. */
export type SyncMode = "two-way" | "download" | "upload";

/** The id of the pair that syncs files opened from the web drive. */
export const OPEN_FILES_PAIR = "open-files";

/** One local folder linked to one server folder. Pairs never overlap. */
export type SyncPair = {
  id: string;
  localPath: string;
  remoteFolderId: string;
  /** The server path, for display only. */
  remoteLabel: string;
  mode: SyncMode;
  /** Server folders left out of this pair, with all they hold. */
  skipFolders?: { id: string; label: string }[];
  /**
   * Folders and files left out, by their path inside `localPath`. The same
   * path on the server is left out too.
   */
  skipPaths?: string[];
  /**
   * The app's own folder for files opened from the web drive. Only those
   * files sync, and deleting a copy here only closes it.
   */
  opened?: boolean;
};

/** One change to one pair, applied in the main process to the latest pairs. */
export type PairEdit =
  | { mode: SyncMode }
  | { skipPath: string }
  | { syncPath: string }
  | { remove: true };

export type UpdateChannel = "auto" | "stable" | "rc";

export type Settings = {
  serverUrl: string | null;
  /** The signed-in account, for display. */
  email: string | null;
  deviceName: string;
  pairs: SyncPair[];
  /** Extra ignore patterns; `*` and `?` match within one name. */
  ignore: string[];
  minFreeBytes: number;
  uploadLimitKBps: number | null;
  downloadLimitKBps: number | null;
  /** Files that sync at the same time, in each direction. */
  filesAtOnce: number;
  /** Epoch ms; 0 pauses until resumed. */
  pausedUntil: number | null;
  startAtLogin: boolean;
  /** The person chose to add folders later, so setup stops asking. */
  setupSkipped: boolean;
  /** The same choices as the server's update channel. */
  updateChannel: UpdateChannel;
  /**
   * The version the app last installed by itself, so one that fails is not
   * tried again, and whether to start hidden after it.
   */
  updateTried: { version: string; hidden: boolean } | null;
  /** Ask before stopping one file from syncing. */
  confirmStopSync: boolean;
  /** Skipped links when the person hid their bar on Activity; more brings it back. */
  hiddenLinks: number;
  theme: Theme;
  /** Holds a folder per account for files opened from the web drive; null is the app's own. */
  openFilesPath: string | null;
  /** A Change… of openFilesPath that isn't finished yet. */
  openFilesMove: { from: string; to: string } | null;
  /** The signed-in account's Files folder on the server, once a file was opened. */
  filesRootId: string | null;
};

export type EngineConfig = {
  serverUrl: string;
  token: string;
  deviceName: string;
  pairs: SyncPair[];
  ignore: string[];
  minFreeBytes: number;
  uploadLimitKBps: number | null;
  downloadLimitKBps: number | null;
  filesAtOnce: number;
  paused: boolean;
};

export type IssueKind =
  | "invalid-name"
  | "quota"
  | "disk-full"
  | "folder-missing"
  | "folder-emptied"
  | "server-folder-gone"
  /** A link on this computer; sync leaves links alone. */
  | "link"
  | "error";

/** Something that stops one item or one pair from syncing. */
export type Issue = {
  pairId: string;
  rel: string;
  source: "scan" | "operation";
  kind: IssueKind;
  message: string;
  remoteId?: string;
};

/** A file changed on both sides; the local version was kept as `copyRel`. */
export type Conflict = {
  id: number;
  pairId: string;
  rel: string;
  copyRel: string;
};

export type Activity = {
  pairId: string;
  rel: string;
  direction: "up" | "down";
  /** Waiting: stopped by a pause, or the server asked to try again later. */
  state: "active" | "done" | "failed" | "waiting";
  bytes: number;
  doneBytes: number;
  at: number;
  /** Every byte is sent and the server is checking the file. */
  checking?: boolean;
  /** Why it failed or waits, in words for the person. */
  reason?: string;
};

/** A transfer planned for the folder syncing now that has not started. */
export type WaitingFile = Pick<
  Activity,
  "pairId" | "rel" | "direction" | "bytes"
>;

export type EngineState =
  | "starting"
  | "idle"
  | "syncing"
  | "paused"
  | "offline"
  | "problem"
  | "signed-out";

export type EngineStatus = {
  state: EngineState;
  /** The problem lasts until the owner reviews a storage change. */
  needsReview: boolean;
  uploadSpeed: number | null;
  uploadRemainingBytes: number;
  /** Files moving now plus the ones planned after them. */
  pendingFiles: number;
  pendingBytes: number;
  /** Bytes moved this pass, so progress fills once across the whole sync. */
  movedBytes: number;
  /** Folders this pass has not reached; their work is not counted yet. */
  uncheckedFolders: number;
  /** Up to 100 waiting transfers each: the next to start, and the biggest. */
  waitingFiles: { next: WaitingFile[]; biggest: WaitingFile[] };
  fileCount: number;
  activity: Activity[];
  conflicts: Conflict[];
  issues: Issue[];
  /** Left out on purpose, so they don't need the person. */
  links: Issue[];
  folderSizes: Record<
    string,
    { server: SizeReading | null; computer: SizeReading | null }
  >;
};

export type SizeReading = { bytes: number; at: number };

export type ConflictChoice = "keep-server" | "keep-mine";

/** From the main process to the engine. */
export type EngineCommand =
  | { type: "configure"; config: EngineConfig }
  | { type: "sync-now" }
  | { type: "resolve-conflict"; id: number; choice: ConflictChoice }
  | { type: "resolve-pair"; pairId: string; choice: "download-again" | "apply" }
  | { type: "trashed"; requestId: number; error: string | null }
  | (EngineQuestion & { requestId: number })
  /** Finish the action in flight, close the database, then exit. */
  | { type: "stop"; cancelUploads: boolean };

/** Commands the engine answers with an `answer` event. */
export type EngineQuestion =
  /** Syncs a file opened from the web drive and answers with its path. */
  | { type: "open"; fileId: string }
  /**
   * Closes opened files last used before `before`, except copies with
   * changes the server does not have yet. Answers with how many stay open.
   */
  | { type: "close-opened"; before: number }
  | { type: "opened-info" };

/** From the engine to the main process. */
export type EngineEvent =
  | { type: "status"; status: EngineStatus }
  | { type: "notify"; title: string; body: string }
  | { type: "trash"; requestId: number; path: string }
  /** Null when the engine failed to answer. */
  | { type: "answer"; requestId: number; answer: EngineAnswer | null }
  | { type: "signed-out" }
  /** The server turned this app away; it may have been updated while we ran. */
  | { type: "app-too-old" };

export type OpenAnswer = { path: string } | { error: string };

export type EngineAnswer = OpenAnswer | OpenFilesInfo | number;

/** The folder of files opened from the web drive, for Settings. */
export type OpenFilesInfo = {
  folder: string;
  files: number;
  bytes: number;
  /** Copies with changes the server does not have yet. */
  unsent: number;
};

/** A server folder, for picking what to sync. */
export type ServerFolder = {
  id: string;
  parentId: string | null;
  name: string;
  pathLabel: string;
  isFilesRoot: boolean;
  /** Bytes of files inside, all levels down. */
  size: number;
};

/** Everything the windows show, pushed from the main process. */
export type AppState = {
  appVersion: string;
  settings: Settings;
  signedIn: boolean;
  avatarUrl: string | null;
  /** Null until the server answered, and while offline at start. */
  serverVersion: string | null;
  status: EngineStatus | null;
  /** The server and this app cannot work together until one is updated. */
  versionProblem: {
    side: "server" | "app";
    serverVersion: string;
    needed: string;
  } | null;
  update: { version: string; ready: boolean; manual: boolean } | null;
};

export type Result = { error: string | null };

export type WindowCommand = "settings" | "custom-pause";

/** What the preload script exposes to the windows as `window.staaash`. */
export type DesktopApi = {
  getState: () => Promise<AppState>;
  onState: (listener: (state: AppState) => void) => () => void;
  connect: (serverUrl: string) => Promise<Result>;
  refreshProfile: () => Promise<void>;
  serverFolders: () => Promise<
    | { folders: ServerFolder[]; homeDir: string; freeBytes: number }
    | { error: string }
  >;
  chooseFolder: (defaultPath: string) => Promise<string | null>;
  folderWarning: (localPath: string) => Promise<string | null>;
  /** The folders directly inside `rel`, a `/` path within `localPath`, that sync would see. */
  localFolders: (localPath: string, rel: string) => Promise<string[]>;
  createServerFolder: (
    parentId: string,
    name: string,
  ) => Promise<{ folder: ServerFolder } | { error: string }>;
  savePairs: (pairs: SyncPair[]) => Promise<Result>;
  editPair: (pairId: string, edit: PairEdit) => Promise<Result>;
  updateSettings: (patch: Partial<Settings>) => Promise<void>;
  pause: (minutes: number | null) => Promise<void>;
  openStaaash: () => Promise<Result>;
  openFolder: (pairId: string, rel?: string) => Promise<void>;
  openSyncLog: () => Promise<void>;
  /** Runs a sync pass now, so failed and waiting files are tried again. */
  syncNow: () => Promise<void>;
  resolveConflict: (id: number, choice: ConflictChoice) => Promise<void>;
  resolvePair: (
    pairId: string,
    choice: "download-again" | "apply",
  ) => Promise<void>;
  /** What the tray last asked this window to show, once. */
  takeCommand: () => Promise<WindowCommand | null>;
  onCommand: (listener: () => void) => () => void;
  /** The drive window's top row follows the web page below it. */
  onDriveTheme: (listener: (dark: boolean) => void) => () => void;
  installUpdate: () => Promise<void>;
  checkForUpdates: () => Promise<"found" | "current" | "failed">;
  signOut: () => Promise<void>;
  openFilesInfo: () => Promise<OpenFilesInfo>;
  showOpenFiles: () => Promise<void>;
  /** Picks another place for opened files; null when cancelled. */
  moveOpenFiles: () => Promise<Result | null>;
  clearOpenFiles: () => Promise<OpenFilesInfo>;
};
