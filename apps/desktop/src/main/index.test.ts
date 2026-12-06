import { EventEmitter } from "node:events";
import { beforeEach, expect, it, vi } from "vite-plus/test";

import type { AppState, Settings } from "../shared/types";

const mocks = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
  session: vi.fn(),
  createApi: vi.fn(),
  signIn: vi.fn(),
  saveSettings: vi.fn(),
  postMessage: vi.fn(),
  stop: vi.fn(),
  publish: vi.fn(),
  fork: vi.fn(),
  ready: Promise.resolve(),
  engine: null as EventEmitter | null,
  start: vi.fn(),
  reset: vi.fn(),
  openLink: vi.fn(),
  saveToken: vi.fn(),
  fetchVersion: vi.fn(),
  appOn:
    vi.fn<(event: string, handler: (...args: unknown[]) => void) => void>(),
  userId: "first-user" as string | null,
  folders: vi.fn(),
  menuEntry: vi.fn(),
  openFiles: null as {
    findSynced: (fileId: string, rev: number) => Promise<string | null>;
  } | null,
}));

vi.mock("node:fs/promises", () => ({
  rm: vi.fn(),
  readdir: vi.fn(async () => ["sync.db", "sync.log"]),
}));
vi.mock("electron", () => ({
  app: {
    requestSingleInstanceLock: () => true,
    on: mocks.appOn,
    whenReady: () => mocks.ready,
    getPath: () => "/unused-test-data",
    getVersion: () => "2.0.0",
    setAppUserModelId: vi.fn(),
    getLoginItemSettings: () => ({ wasOpenedAtLogin: false }),
  },
  ipcMain: {
    handle: (channel: string, handler: (...args: unknown[]) => unknown) =>
      mocks.handlers.set(channel, handler),
  },
  nativeTheme: { themeSource: "system" },
  Notification: { isSupported: () => false },
  powerMonitor: { on: vi.fn() },
  utilityProcess: { fork: mocks.fork },
}));
vi.mock("../engine/api", () => ({
  VERSION_TIMEOUT_MS: 15_000,
  createApi: mocks.createApi,
  fetchVersion: mocks.fetchVersion,
}));
vi.mock("../engine/transfer", () => ({ freeBytes: vi.fn() }));
vi.mock("./open-files", () => ({
  OpenFiles: class {
    constructor(deps: NonNullable<typeof mocks.openFiles>) {
      mocks.openFiles = deps;
    }
    start = mocks.start;
    reset = mocks.reset;
    openLink = mocks.openLink;
    folders = mocks.folders;
  },
}));
vi.mock("./auth", () => ({
  signInWithBrowser: mocks.signIn,
  signOutDevice: vi.fn(),
  webSessionUrl: vi.fn(),
}));
vi.mock("./settings", () => ({
  loadSettings: (): Settings => ({
    serverUrl: "https://drive.example.test",
    email: "first@example.test",
    userId: mocks.userId,
    deviceName: "Test computer",
    pairs: [],
    ignore: [],
    minFreeBytes: 0,
    uploadLimitKBps: null,
    downloadLimitKBps: null,
    pausedUntil: null,
    startAtLogin: false,
    setupSkipped: true,
    updateChannel: "auto",
    confirmStopSync: true,
    filesAtOnce: 4,
    theme: "system",
    openFilesPath: null,
  }),
  loadToken: () => "first-token",
  saveSettings: mocks.saveSettings,
  saveToken: mocks.saveToken,
}));
vi.mock("./system", async (importOriginal) => ({
  foldersOverlap: (await importOriginal<typeof import("./system")>())
    .foldersOverlap,
  setStartAtLogin: vi.fn(),
  installLinuxMenuEntry: mocks.menuEntry,
  pointLinuxEntriesAt: () => {},
}));
vi.mock("./tray", () => ({
  createTray: () => ({ update: vi.fn(), rebuild: vi.fn() }),
}));
vi.mock("./updates", () => ({ startUpdates: vi.fn() }));
vi.mock("./windows", () => ({
  browserDownloads: { activeCount: 0, register: vi.fn(), reset: vi.fn() },
  resetAppWindow: vi.fn(),
  openMainWindow: vi.fn(),
  takeCommand: vi.fn(),
  localWindows: () => [{ webContents: { send: mocks.publish } }],
}));

const invoke = <T = void>(channel: string, ...args: unknown[]) =>
  mocks.handlers.get(channel)!(undefined, ...args) as T;
const state = () => invoke<AppState>("get-state");
const refresh = () => invoke<Promise<void>>("refresh-profile");
const deferredSession = () => {
  let resolve!: (value: { user: { avatarUrl: string | null } }) => void;
  const promise = new Promise<{ user: { avatarUrl: string | null } }>(
    (done) => {
      resolve = done;
    },
  );
  return { promise, resolve };
};

beforeEach(async () => {
  mocks.userId = "first-user";
  mocks.saveToken.mockReset();
  mocks.fetchVersion
    .mockReset()
    .mockResolvedValue({ version: "2.0.0", minClientVersion: "2.0.0" });
  vi.resetModules();
  vi.clearAllMocks();
  mocks.handlers.clear();
  mocks.session
    .mockReset()
    .mockResolvedValue({ user: { avatarUrl: "photo-a" } });
  mocks.createApi.mockReturnValue({ session: mocks.session });
  mocks.folders.mockResolvedValue([]);
  mocks.menuEntry.mockResolvedValue(undefined);
  mocks.stop.mockImplementation((finish: () => void) => finish());
  mocks.signIn.mockResolvedValue({
    token: "second-token",
    email: "second@example.test",
    userId: "second-user",
    avatarUrl: "photo-b",
  });
  const { utilityProcess } = await import("electron");
  mocks.fork.mockImplementation(() => {
    const child = new EventEmitter();
    mocks.engine = child;
    return Object.assign(child, {
      postMessage: (command: { type: string }) => {
        mocks.postMessage(command);
        if (command.type === "stop") mocks.stop(() => child.emit("exit", 0));
      },
    }) as ReturnType<typeof utilityProcess.fork>;
  });
  await import("./index");
  await vi.waitFor(() => expect(mocks.saveSettings).toHaveBeenCalled());
  mocks.saveSettings.mockClear();
  mocks.postMessage.mockClear();
});

it("loads an existing account's photo without saving settings or reconfiguring sync", async () => {
  expect(state().avatarUrl).toBeNull();
  await refresh();
  expect(state().avatarUrl).toBe("photo-a");
  expect(mocks.publish).toHaveBeenLastCalledWith(
    "state",
    expect.objectContaining({ avatarUrl: "photo-a" }),
  );
  expect(mocks.saveSettings).not.toHaveBeenCalled();
  expect(mocks.postMessage).not.toHaveBeenCalled();
});

it("shares an outstanding refresh and can fetch a changed or removed photo", async () => {
  const pending = deferredSession();
  mocks.session.mockReturnValueOnce(pending.promise);
  const first = refresh();
  const second = refresh();
  expect(mocks.session).toHaveBeenCalledTimes(1);
  pending.resolve({ user: { avatarUrl: "photo-a" } });
  await Promise.all([first, second]);
  mocks.session.mockResolvedValueOnce({ user: { avatarUrl: "photo-b" } });
  await refresh();
  expect(state().avatarUrl).toBe("photo-b");
  mocks.session.mockResolvedValueOnce({ user: { avatarUrl: null } });
  await refresh();
  expect(state().avatarUrl).toBeNull();
});

it("keeps the last photo when offline and allows the next refresh", async () => {
  await refresh();
  mocks.session.mockRejectedValueOnce(new Error("Offline"));
  await refresh();
  expect(state().avatarUrl).toBe("photo-a");
  await refresh();
  expect(mocks.session).toHaveBeenCalledTimes(3);
  expect(mocks.postMessage).not.toHaveBeenCalled();
});

it("bounds the account request and keeps the photo on timeout", async () => {
  await refresh();
  const controller = new AbortController();
  const timeout = vi
    .spyOn(AbortSignal, "timeout")
    .mockReturnValue(controller.signal);
  mocks.createApi.mockImplementationOnce(
    (_url: string, _token: string, signal: AbortSignal) => ({
      session: () =>
        new Promise((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason), {
            once: true,
          });
        }),
    }),
  );
  const pending = refresh();
  expect(timeout).toHaveBeenCalledWith(10_000);
  controller.abort(new Error("Timed out"));
  await pending;
  timeout.mockRestore();
  expect(state().avatarUrl).toBe("photo-a");
});

it("clears the photo at sign-out and ignores a late account reply", async () => {
  await refresh();
  const pending = deferredSession();
  mocks.session.mockReturnValueOnce(pending.promise);
  const request = refresh();
  await invoke<Promise<void>>("sign-out");
  expect(state()).toMatchObject({ signedIn: false, avatarUrl: null });
  pending.resolve({ user: { avatarUrl: "old-photo" } });
  await request;
  expect(state().avatarUrl).toBeNull();
  await refresh();
  expect(mocks.session).toHaveBeenCalledTimes(2);
});

it("keeps the sync log at sign-out and deletes the rest", async () => {
  const { rm } = await import("node:fs/promises");
  await invoke<Promise<void>>("sign-out");
  const removed = vi.mocked(rm).mock.calls.map(([file]) => String(file));
  expect(removed.some((file) => file.endsWith("sync.db"))).toBe(true);
  expect(removed.some((file) => file.endsWith("sync.log"))).toBe(false);
});

it("stops a sign-out that cannot list the account's data", async () => {
  const { readdir, rm } = await import("node:fs/promises");
  vi.mocked(readdir).mockRejectedValueOnce(
    Object.assign(new Error("denied"), { code: "EACCES" }),
  );
  await expect(invoke<Promise<void>>("sign-out")).rejects.toThrow("denied");
  expect(rm).not.toHaveBeenCalled();
});

it("keeps the new sign-in photo and its pending refresh when an old reply arrives", async () => {
  const old = deferredSession();
  mocks.session.mockReturnValueOnce(old.promise);
  const oldRequest = refresh();
  await invoke<Promise<unknown>>("connect", "https://other.example.test");
  expect(state().avatarUrl).toBe("photo-b");
  const current = deferredSession();
  mocks.session.mockReturnValueOnce(current.promise);
  const currentRequest = refresh();
  expect(mocks.session).toHaveBeenCalledTimes(2);
  old.resolve({ user: { avatarUrl: "old-photo" } });
  await oldRequest;
  expect(state().avatarUrl).toBe("photo-b");
  void refresh();
  expect(mocks.session).toHaveBeenCalledTimes(2);
  current.resolve({ user: { avatarUrl: "new-photo" } });
  await currentRequest;
  expect(state().avatarUrl).toBe("new-photo");
});

it("does not release a new account's pending refresh when a request began during reset", async () => {
  let finishStop: (() => void) | undefined;
  mocks.stop.mockImplementationOnce((finish: () => void) => {
    finishStop = finish;
  });
  const connecting = invoke<Promise<unknown>>(
    "connect",
    "https://other.example.test",
  );
  await vi.waitFor(() => expect(finishStop).toBeDefined());
  const old = deferredSession();
  mocks.session.mockReturnValueOnce(old.promise);
  const oldRequest = refresh();
  finishStop!();
  await connecting;
  const current = deferredSession();
  mocks.session.mockReturnValueOnce(current.promise);
  const currentRequest = refresh();
  expect(mocks.session).toHaveBeenCalledTimes(2);
  old.resolve({ user: { avatarUrl: "old-photo" } });
  await oldRequest;
  void refresh();
  expect(mocks.session).toHaveBeenCalledTimes(2);
  expect(state().avatarUrl).toBe("photo-b");
  current.resolve({ user: { avatarUrl: "new-photo" } });
  await currentRequest;
  expect(state().avatarUrl).toBe("new-photo");
});

it("waits for sync's answer about a synced copy past a slow version check", async () => {
  vi.useFakeTimers();
  try {
    const found = mocks.openFiles!.findSynced("f1", 3);
    const [asked] = mocks.postMessage.mock.calls.find(
      ([command]) => command.type === "find-synced",
    )!;
    // The engine only answers once it has its settings, after the version check.
    await vi.advanceTimersByTimeAsync(14_000);
    mocks.engine!.emit("message", {
      type: "synced",
      requestId: asked.requestId,
      path: "/sync/report.docx",
    });
    await expect(found).resolves.toBe("/sync/report.docx");
  } finally {
    vi.useRealTimers();
  }
});

it("runs a sync pass when a window asks to retry", () => {
  invoke("sync-now");
  expect(mocks.postMessage).toHaveBeenCalledWith({ type: "sync-now" });
});

const pairAt = (localPath: string) => ({
  id: "new",
  localPath,
  remoteFolderId: "root",
  remoteLabel: "Files",
  mode: "two-way",
});

it("checks a new synced folder against copies whose list is still loading", async () => {
  mocks.folders.mockReturnValue(
    new Promise((done) => setTimeout(() => done(["/home/me/Opened"]), 10)),
  );
  await expect(
    invoke<Promise<{ error: string | null }>>("save-pairs", [
      pairAt("/home/me/Opened/inside"),
    ]),
  ).resolves.toEqual({
    error: expect.stringContaining("holds files opened from the drive"),
  });
});

it("refuses a new synced folder while the opened copies can't be read", async () => {
  mocks.folders.mockRejectedValue(
    Object.assign(new Error("denied"), { code: "EACCES" }),
  );
  await expect(
    invoke<Promise<{ error: string | null }>>("save-pairs", [
      pairAt("/home/me/Sync"),
    ]),
  ).resolves.toEqual({
    error: expect.stringContaining("Couldn't read the list of files opened"),
  });
  expect(mocks.saveSettings).not.toHaveBeenCalled();
});

it("leaves opened files closed after a sign-out during startup", async () => {
  let finishStartup!: () => void;
  mocks.menuEntry.mockReturnValue(
    new Promise<void>((done) => {
      finishStartup = done;
    }),
  );
  let finishReset!: () => void;
  mocks.reset.mockReturnValue(
    new Promise<void>((done) => {
      finishReset = done;
    }),
  );
  vi.resetModules();
  mocks.handlers.clear();
  await import("./index");
  await vi.waitFor(() => expect(mocks.menuEntry).toHaveBeenCalled());
  mocks.start.mockClear();
  const signingOut = invoke<Promise<void>>("sign-out");
  await vi.waitFor(() => expect(mocks.reset).toHaveBeenCalled());
  // Startup finishes while the sign-out is still putting copies away.
  finishStartup();
  await new Promise((done) => setTimeout(done, 10));
  finishReset();
  await signingOut;
  await new Promise((done) => setTimeout(done, 10));
  expect(mocks.start).not.toHaveBeenCalled();
});

it("learns the account id of an older sign-in before opening a file", async () => {
  mocks.userId = null;
  vi.resetModules();
  mocks.handlers.clear();
  mocks.appOn.mockClear();
  await import("./index");
  await vi.waitFor(() => expect(mocks.menuEntry).toHaveBeenCalledTimes(2));
  mocks.saveSettings.mockClear();
  mocks.session.mockResolvedValue({
    user: { avatarUrl: null, id: "first-user" },
  });
  const [, secondInstance] = mocks.appOn.mock.calls.find(
    ([event]) => event === "second-instance",
  )!;
  const link =
    "staaash://open?server=https%3A%2F%2Fdrive.example.test&ticket=t";
  secondInstance({}, ["staaash", link]);
  await vi.waitFor(() => expect(mocks.openLink).toHaveBeenCalledWith(link));
  expect(mocks.saveSettings).toHaveBeenCalledWith(
    expect.objectContaining({ userId: "first-user" }),
  );
});

it("never sends a new sign-in's token to the server signed in before", async () => {
  await invoke<Promise<void>>("sign-out");
  mocks.fetchVersion.mockClear();
  // The second version check runs inside the sign-in, with the new token
  // set and before the new address is saved.
  let checked!: () => void;
  const held = new Promise<void>((done) => {
    checked = done;
  });
  mocks.fetchVersion.mockResolvedValueOnce({
    version: "2.0.0",
    minClientVersion: "2.0.0",
  });
  mocks.fetchVersion.mockImplementationOnce(async () => {
    await held;
    return { version: "2.0.0", minClientVersion: "2.0.0" };
  });
  const connecting = invoke<Promise<unknown>>(
    "connect",
    "https://other.example.test",
  );
  await vi.waitFor(() => expect(mocks.fetchVersion).toHaveBeenCalledTimes(2));
  void refresh();
  checked();
  await connecting;
  expect(mocks.createApi).not.toHaveBeenCalledWith(
    "https://drive.example.test",
    "second-token",
    expect.anything(),
  );
  expect(mocks.createApi).toHaveBeenCalledWith(
    "https://other.example.test",
    "second-token",
    expect.anything(),
  );
});

it("saves a new sign-in's server before its token, so a crash can't pair them wrong", async () => {
  await invoke<Promise<void>>("sign-out");
  await invoke<Promise<unknown>>("connect", "https://other.example.test");
  const settingsAt = mocks.saveSettings.mock.calls.findIndex(
    ([saved]) => saved.serverUrl === "https://other.example.test",
  );
  const tokenAt = mocks.saveToken.mock.calls.findIndex(
    ([value]) => value === "second-token",
  );
  expect(mocks.saveSettings.mock.invocationCallOrder[settingsAt]).toBeLessThan(
    mocks.saveToken.mock.invocationCallOrder[tokenAt],
  );
});
