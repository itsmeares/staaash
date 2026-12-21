import { EventEmitter } from "node:events";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import type { AppState, Settings } from "../shared/types";
import type { startUpdates, UpdateState } from "./updates";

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
  on: vi.fn(),
  openPath: vi.fn(async () => ""),
  exists: vi.fn((_path: string) => false),
  ready: Promise.resolve(),
  updates: null as ReturnType<typeof startUpdates> | null,
  onUpdate: null as ((update: UpdateState | null) => void) | null,
  minClientVersion: "2.0.0",
  settings: {} as Partial<Settings>,
  windowOpen: vi.fn(() => false),
  /** What the engine answers to a question, by its type. */
  answers: {} as Record<string, unknown>,
}));

vi.mock("node:fs", () => ({ existsSync: mocks.exists }));
vi.mock("node:fs/promises", () => ({
  mkdir: vi.fn(async () => {}),
  rename: vi.fn(async () => {}),
  copyFile: vi.fn(async () => {}),
  writeFile: vi.fn(),
  readFile: vi.fn(async () => {
    throw Object.assign(new Error("missing"), { code: "ENOENT" });
  }),
  rm: vi.fn(),
  rmdir: vi.fn(async () => {}),
  cp: vi.fn(async () => {}),
  stat: vi.fn(async () => ({ size: 1, mtimeMs: 1 })),
  readdir: vi.fn(async () => ["sync.db", "sync.log"]),
}));
vi.mock("electron", () => ({
  app: {
    requestSingleInstanceLock: () => true,
    on: mocks.on,
    once: mocks.on,
    isPackaged: true,
    setAsDefaultProtocolClient: vi.fn(),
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
  shell: { openPath: mocks.openPath, trashItem: vi.fn(async () => {}) },
  dialog: {
    showOpenDialog: async () => ({
      canceled: false,
      filePaths: ["/elsewhere"],
    }),
  },
  powerMonitor: { on: vi.fn() },
  utilityProcess: { fork: mocks.fork },
}));
vi.mock("../engine/api", () => ({
  ApiError: class extends Error {},
  createApi: mocks.createApi,
  fetchVersion: async () => ({
    version: "2.0.0",
    minClientVersion: mocks.minClientVersion,
  }),
}));
vi.mock("../engine/transfer", () => ({ freeBytes: vi.fn() }));
vi.mock("./auth", () => ({
  signInWithBrowser: mocks.signIn,
  signOutDevice: vi.fn(),
  webSessionUrl: vi.fn(),
}));
vi.mock("./settings", () => ({
  loadSettings: (): Settings => ({
    serverUrl: "https://drive.example.test",
    email: "first@example.test",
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
    updateTried: null,
    confirmStopSync: true,
    hiddenLinks: 0,
    filesAtOnce: 4,
    theme: "system",
    openFilesPath: null,
    openFilesMove: null,
    filesRootId: null,
    ...mocks.settings,
  }),
  loadToken: () => "first-token",
  saveSettings: mocks.saveSettings,
  saveToken: vi.fn(),
}));
vi.mock("./system", () => ({
  foldersOverlap: () => false,
  setStartAtLogin: vi.fn(),
  installLinuxMenuEntry: async () => {},
  pointLinuxEntriesAt: () => {},
  removeOldUpdateCache: async () => {},
}));
vi.mock("./tray", () => ({
  createTray: () => ({ update: vi.fn(), rebuild: vi.fn() }),
}));
vi.mock("./updates", () => ({
  startUpdates: (onChange: (update: UpdateState | null) => void) => {
    mocks.onUpdate = onChange;
    return mocks.updates;
  },
}));
vi.mock("./windows", () => ({
  addZoomShortcut: vi.fn(),
  anyWindowOpen: mocks.windowOpen,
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
  mocks.answers = {};
  mocks.exists.mockReset().mockReturnValue(false);
  const fs = await import("node:fs/promises");
  vi.mocked(fs.readdir)
    .mockReset()
    .mockResolvedValue(["sync.db", "sync.log"] as never);
  vi.mocked(fs.readFile).mockImplementation(async () => {
    throw Object.assign(new Error("missing"), { code: "ENOENT" });
  });
  vi.resetModules();
  vi.clearAllMocks();
  mocks.handlers.clear();
  mocks.updates = null;
  mocks.minClientVersion = "2.0.0";
  mocks.settings = {};
  mocks.windowOpen.mockReturnValue(false);
  mocks.session
    .mockReset()
    .mockResolvedValue({ user: { avatarUrl: "photo-a" } });
  mocks.createApi.mockReturnValue({ session: mocks.session });
  mocks.stop.mockImplementation((finish: () => void) => finish());
  mocks.signIn.mockResolvedValue({
    token: "second-token",
    email: "second@example.test",
    avatarUrl: "photo-b",
  });
  const { utilityProcess } = await import("electron");
  mocks.fork.mockImplementation(() => {
    const child = new EventEmitter();
    return Object.assign(child, {
      postMessage: (command: { type: string; requestId?: number }) => {
        mocks.postMessage(command);
        if (command.type === "stop") mocks.stop(() => child.emit("exit", 0));
        if (command.requestId && command.type in mocks.answers)
          queueMicrotask(() =>
            child.emit("message", {
              type: "answer",
              requestId: command.requestId,
              answer: mocks.answers[command.type],
            }),
          );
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

it("runs a sync pass when a window asks to retry", () => {
  invoke("sync-now");
  expect(mocks.postMessage).toHaveBeenCalledWith({ type: "sync-now" });
});

const openFromLink = (name: string) => {
  const openUrl = mocks.on.mock.calls.find(
    ([event]) => event === "open-url",
  )![1] as (event: { preventDefault: () => void }, link: string) => void;
  mocks.createApi.mockReturnValue({
    session: mocks.session,
    openFile: async () => ({ file: { id: "f1", name } }),
    folders: async () => ({ folders: [{ id: "root", isFilesRoot: true }] }),
  });
  openUrl(
    { preventDefault: () => {} },
    "staaash://open?server=https%3A%2F%2Fdrive.example.test&ticket=t",
  );
};

it("opens a file from a drive link once sync has it", async () => {
  mocks.answers.open = { path: "/copies/report.docx" };
  openFromLink("report.docx");
  await vi.waitFor(() =>
    expect(mocks.openPath).toHaveBeenCalledWith("/copies/report.docx"),
  );
  expect(mocks.postMessage).toHaveBeenCalledWith(
    expect.objectContaining({
      type: "configure",
      config: expect.objectContaining({
        pairs: [
          expect.objectContaining({
            id: "open-files",
            remoteFolderId: "root",
            opened: true,
          }),
        ],
      }),
    }),
  );
});

it("never opens a program from a drive link", async () => {
  openFromLink("setup.exe");
  await vi.waitFor(() =>
    expect(mocks.createApi).toHaveBeenCalledWith(
      "https://drive.example.test",
      "first-token",
      expect.anything(),
    ),
  );
  await new Promise((resolve) => setTimeout(resolve, 10));
  expect(mocks.postMessage).not.toHaveBeenCalledWith(
    expect.objectContaining({ type: "open" }),
  );
  expect(mocks.openPath).not.toHaveBeenCalled();
});

it("keeps an account's records while opened files wait to be sent", async () => {
  const fs = await import("node:fs/promises");
  mocks.answers.open = { path: "/copies/report.docx" };
  openFromLink("report.docx");
  await vi.waitFor(() =>
    expect(mocks.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ type: "open" }),
    ),
  );
  mocks.answers["close-opened"] = 1;
  await invoke<Promise<void>>("sign-out");
  const kept = vi
    .mocked(fs.rename)
    .mock.calls.map(([from, to]) => [String(from), String(to)]);
  const saved = kept.find(([from]) => from.endsWith("sync.db"));
  expect(saved?.[1]).toMatch(/kept/);
  expect(state().settings.filesRootId).toBeNull();

  // The same account signs in again and gets its records back.
  const keptDir = saved![1].slice(0, -"sync.db".length);
  vi.mocked(fs.readFile).mockImplementation(async (file) => {
    if (file === `${keptDir}root.json`)
      return JSON.stringify({ filesRootId: "root" });
    throw Object.assign(new Error("missing"), { code: "ENOENT" });
  });
  mocks.signIn.mockResolvedValueOnce({
    token: "again",
    email: "first@example.test",
    avatarUrl: null,
  });
  await invoke<Promise<unknown>>("connect", "https://drive.example.test");
  expect(vi.mocked(fs.copyFile)).toHaveBeenCalledWith(
    `${keptDir}sync.db`,
    expect.stringMatching(/sync\.db$/),
  );
  expect(state().settings.filesRootId).toBe("root");
  // Gone only once the sign-in is saved.
  expect(vi.mocked(fs.rm)).toHaveBeenCalledWith(keptDir.slice(0, -1), {
    recursive: true,
    force: true,
  });
});

it("gives the same account its records back when it signs in again", async () => {
  const fs = await import("node:fs/promises");
  mocks.answers.open = { path: "/copies/report.docx" };
  openFromLink("report.docx");
  await vi.waitFor(() =>
    expect(mocks.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ type: "open" }),
    ),
  );
  mocks.answers["close-opened"] = 1;
  mocks.signIn.mockResolvedValueOnce({
    token: "again",
    email: "first@example.test",
    avatarUrl: null,
  });
  await invoke<Promise<unknown>>("connect", "https://drive.example.test");
  const kept = vi
    .mocked(fs.rename)
    .mock.calls.find(([from]) => String(from).endsWith("sync.db"))![1];
  expect(vi.mocked(fs.copyFile)).toHaveBeenCalledWith(
    kept,
    expect.stringMatching(/sync\.db$/),
  );
  expect(state().settings.filesRootId).toBe("root");
});

// The app joins paths the way this computer writes them.
const onDisk = (...parts: string[]) => path.join(path.sep, ...parts);
const openFiles = onDisk("unused-test-data", "Open files");
const picked = onDisk("elsewhere", "Staaash open files");

it("takes back the records of a sign-out that stopped halfway", async () => {
  const fs = await import("node:fs/promises");
  vi.resetModules();
  vi.clearAllMocks();
  mocks.exists.mockImplementation(
    (file) => file.includes("kept") && file.endsWith("root.json"),
  );
  await import("./index");
  await vi.waitFor(() => expect(mocks.fork).toHaveBeenCalled());
  const [from, to] = vi.mocked(fs.copyFile).mock.calls[0]!.map(String);
  expect(from).toMatch(/kept.*sync\.db$/);
  expect(to).toBe(onDisk("unused-test-data", "sync", "sync.db"));
  // Before the engine opens its records.
  expect(vi.mocked(fs.copyFile).mock.invocationCallOrder[0]).toBeLessThan(
    mocks.fork.mock.invocationCallOrder[0]!,
  );
  expect(vi.mocked(fs.rm)).toHaveBeenCalledWith(path.dirname(from), {
    recursive: true,
    force: true,
  });
});

it("stops a sign-in when kept records can't be read", async () => {
  const fs = await import("node:fs/promises");
  vi.mocked(fs.readFile).mockRejectedValue(
    Object.assign(new Error("denied"), { code: "EACCES" }),
  );
  mocks.signIn.mockResolvedValueOnce({
    token: "again",
    email: "first@example.test",
    avatarUrl: null,
  });
  await expect(
    invoke<Promise<unknown>>("connect", "https://drive.example.test"),
  ).resolves.toEqual({ error: "denied" });
  expect(vi.mocked(fs.copyFile)).not.toHaveBeenCalled();
  expect(vi.mocked(fs.rm)).not.toHaveBeenCalled();
  expect(state().settings.email).toBe("first@example.test");
});

it("keeps nothing when every opened file reached the drive", async () => {
  const fs = await import("node:fs/promises");
  mocks.answers.open = { path: "/copies/report.docx" };
  openFromLink("report.docx");
  await vi.waitFor(() =>
    expect(mocks.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ type: "open" }),
    ),
  );
  mocks.answers["close-opened"] = 0;
  await invoke<Promise<void>>("sign-out");
  expect(vi.mocked(fs.rename)).not.toHaveBeenCalled();
});

it("moves every account's folder back when one can't move", async () => {
  const fs = await import("node:fs/promises");
  vi.mocked(fs.readdir).mockResolvedValueOnce(["a", "b"] as never);
  mocks.exists.mockImplementation((file) =>
    file.startsWith(openFiles + path.sep),
  );
  vi.mocked(fs.rename)
    .mockResolvedValueOnce()
    .mockRejectedValueOnce(
      Object.assign(new Error("denied"), { code: "EACCES" }),
    );
  const result =
    await invoke<Promise<{ error: string | null }>>("move-open-files");
  expect(result.error).toBe("denied");
  expect(vi.mocked(fs.rename).mock.calls.at(-1)).toEqual([
    path.join(picked, "a"),
    path.join(openFiles, "a"),
  ]);
  expect(state().settings.openFilesPath).toBeNull();
  expect(state().settings.openFilesMove).toBeNull();
});

const oneFile = [{ isFile: () => true, name: "x.docx", parentPath: "/a" }];

it("copies across disks under a temporary name, so a crash never leaves half a folder", async () => {
  const fs = await import("node:fs/promises");
  vi.mocked(fs.readdir)
    .mockResolvedValueOnce(["a"] as never)
    .mockResolvedValue(oneFile as never);
  vi.mocked(fs.rename).mockRejectedValueOnce(
    Object.assign(new Error("other disk"), { code: "EXDEV" }),
  );
  const result =
    await invoke<Promise<{ error: string | null }>>("move-open-files");
  expect(result.error).toBeNull();
  expect(vi.mocked(fs.cp)).toHaveBeenCalledWith(
    path.join(openFiles, "a"),
    path.join(picked, "a.moving"),
    expect.anything(),
  );
  expect(vi.mocked(fs.rename).mock.calls.at(-1)).toEqual([
    path.join(picked, "a.moving"),
    path.join(picked, "a"),
  ]);
  expect(state().settings.openFilesPath).toBe(picked);
});

it("keeps the old folder when a file is saved while it copies", async () => {
  const fs = await import("node:fs/promises");
  const { shell } = await import("electron");
  vi.mocked(fs.readdir)
    .mockResolvedValueOnce(["a"] as never)
    .mockResolvedValue(oneFile as never);
  vi.mocked(fs.rename).mockRejectedValueOnce(
    Object.assign(new Error("other disk"), { code: "EXDEV" }),
  );
  vi.mocked(fs.stat)
    .mockResolvedValueOnce({ size: 1, mtimeMs: 1 } as never)
    .mockResolvedValueOnce({ size: 2, mtimeMs: 2 } as never);
  const result =
    await invoke<Promise<{ error: string | null }>>("move-open-files");
  expect(result.error).toMatch(/changed while it was moving/);
  expect(vi.mocked(shell.trashItem)).not.toHaveBeenCalled();
  expect(vi.mocked(fs.rm)).toHaveBeenCalledWith(path.join(picked, "a.moving"), {
    recursive: true,
    force: true,
  });
  expect(state().settings.openFilesPath).toBeNull();
});

it("finishes a move it couldn't undo before opening the next file", async () => {
  const fs = await import("node:fs/promises");
  const denied = Object.assign(new Error("denied"), { code: "EACCES" });
  vi.mocked(fs.readdir).mockResolvedValueOnce(["a", "b"] as never);
  vi.mocked(fs.rename)
    .mockResolvedValueOnce()
    .mockRejectedValueOnce(denied)
    .mockRejectedValueOnce(denied);
  await invoke<Promise<unknown>>("move-open-files");
  expect(state().settings.openFilesMove).toEqual({
    from: openFiles,
    to: picked,
  });
  expect(mocks.postMessage).not.toHaveBeenCalledWith(
    expect.objectContaining({
      type: "configure",
      config: expect.objectContaining({
        pairs: [expect.objectContaining({ opened: true })],
      }),
    }),
  );

  // The old place's drive is unplugged: the move waits.
  vi.mocked(fs.readdir).mockRejectedValueOnce(
    Object.assign(new Error("missing"), { code: "ENOENT" }),
  );
  openFromLink("report.docx");
  await new Promise((resolve) => setTimeout(resolve, 10));
  expect(mocks.postMessage).not.toHaveBeenCalledWith(
    expect.objectContaining({ type: "open" }),
  );
  expect(state().settings.openFilesMove).not.toBeNull();
  // Nor does a new move start on top of it.
  vi.mocked(fs.readdir).mockRejectedValueOnce(
    Object.assign(new Error("missing"), { code: "ENOENT" }),
  );
  const again =
    await invoke<Promise<{ error: string | null }>>("move-open-files");
  expect(again.error).toMatch(/Couldn't finish moving/);
  expect(state().settings.openFilesMove?.to).toBe(picked);

  // "a" is already there; only "b" still has to move.
  vi.mocked(fs.readdir).mockResolvedValueOnce(["a", "b"] as never);
  mocks.exists.mockImplementation((file) =>
    [picked, path.join(picked, "a")].includes(file),
  );
  vi.mocked(fs.rename).mockClear();
  vi.mocked(fs.mkdir).mockClear();
  mocks.answers.open = { path: "/copies/report.docx" };
  openFromLink("report.docx");
  await vi.waitFor(() =>
    expect(mocks.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ type: "open" }),
    ),
  );
  // A crash may have come before the new place was made.
  expect(vi.mocked(fs.mkdir)).toHaveBeenCalledWith(picked);
  expect(vi.mocked(fs.mkdir).mock.invocationCallOrder[0]).toBeLessThan(
    vi.mocked(fs.rename).mock.invocationCallOrder[0]!,
  );
  expect(vi.mocked(fs.rename).mock.calls).toEqual([
    [path.join(openFiles, "b"), path.join(picked, "b")],
  ]);
  expect(state().settings.openFilesPath).toBe(picked);
  expect(state().settings.openFilesMove).toBeNull();
});

it("won't move opened files from a place that is unplugged", async () => {
  const fs = await import("node:fs/promises");
  await invoke<Promise<unknown>>("move-open-files");
  // Moved once to a place that then goes missing.
  mocks.exists.mockReturnValue(false);
  const result =
    await invoke<Promise<{ error: string | null }>>("move-open-files");
  expect(result.error).toMatch(/is missing/);
  expect(state().settings.openFilesPath).toBe(picked);
  // Nor does Show make it again, for a later move to start from.
  vi.mocked(fs.mkdir).mockClear();
  await invoke<Promise<void>>("show-open-files");
  expect(vi.mocked(fs.mkdir)).not.toHaveBeenCalled();
  expect(mocks.openPath).not.toHaveBeenCalled();
});

it("makes a picked place's account folder without making the place again", async () => {
  const fs = await import("node:fs/promises");
  await invoke<Promise<unknown>>("move-open-files");
  mocks.exists.mockReturnValue(true);
  vi.mocked(fs.mkdir).mockClear();
  await invoke<Promise<void>>("show-open-files");
  expect(vi.mocked(fs.mkdir)).toHaveBeenCalledWith(expect.any(String), {
    recursive: false,
  });
  expect(path.dirname(String(vi.mocked(fs.mkdir).mock.calls[0]![0]))).toBe(
    picked,
  );
});

it("won't move opened files from a place that goes missing while picking", async () => {
  const fs = await import("node:fs/promises");
  await invoke<Promise<unknown>>("move-open-files");
  mocks.exists.mockImplementation((file) => file === picked);
  const { dialog } = await import("electron");
  vi.spyOn(dialog, "showOpenDialog").mockResolvedValueOnce({
    canceled: false,
    filePaths: ["/other"],
  });
  vi.mocked(fs.readdir).mockRejectedValueOnce(
    Object.assign(new Error("missing"), { code: "ENOENT" }),
  );
  const result =
    await invoke<Promise<{ error: string | null }>>("move-open-files");
  expect(result.error).toMatch(/Couldn't read/);
  expect(state().settings.openFilesPath).toBe(picked);
});

it("refuses to move opened files it can't list", async () => {
  const fs = await import("node:fs/promises");
  vi.mocked(fs.readdir).mockRejectedValueOnce(
    Object.assign(new Error("denied"), { code: "EACCES" }),
  );
  const result =
    await invoke<Promise<{ error: string | null }>>("move-open-files");
  expect(result.error).toMatch(/Couldn't read/);
  expect(vi.mocked(fs.rename)).not.toHaveBeenCalled();
});

const READY = { version: "2.1.0", ready: true, manual: false };

/** Starts the app again with an updater that can install by itself. */
const restart = async ({
  update = null,
  firstCheck = Promise.resolve(),
  settings = {},
  argv = [],
}: {
  update?: UpdateState | null;
  firstCheck?: Promise<unknown>;
  settings?: Partial<Settings>;
  argv?: string[];
} = {}) => {
  const { openMainWindow } = await import("./windows");
  vi.resetModules();
  vi.mocked(openMainWindow).mockClear();
  mocks.fork.mockClear();
  mocks.on.mockClear();
  mocks.saveSettings.mockClear();
  mocks.settings = settings;
  const installAlone = vi.fn(async (_silent: boolean) => true);
  mocks.updates = {
    install: vi.fn(),
    installAlone,
    check: vi.fn(),
    // Read once the app listens, like a real check.
    get firstCheck() {
      return firstCheck.then(() => {
        if (update) mocks.onUpdate?.(update);
      });
    },
    setReleaseCandidates: vi.fn(),
  };
  const saved = process.argv;
  process.argv = [...saved, ...argv];
  vi.useFakeTimers({ now: Date.now() });
  await import("./index");
  await vi.advanceTimersByTimeAsync(0);
  process.argv = saved;
  return { installAlone, windows: await import("./windows") };
};
const MINUTE = 60_000;
const emit = (event: string) => {
  for (const [name, run] of mocks.on.mock.calls)
    if (name === event) (run as () => void)();
};
const engineSays = (status: object) =>
  mocks.fork.mock.results
    .at(-1)!
    .value.emit("message", { type: "status", status });

afterEach(() => {
  vi.useRealTimers();
});

it("installs a waiting update before sync or a window starts, and stays hidden", async () => {
  const { installAlone, windows } = await restart({
    update: READY,
    argv: ["--hidden"],
  });

  expect(installAlone).toHaveBeenCalledExactlyOnceWith(true);
  expect(mocks.saveSettings).toHaveBeenLastCalledWith(
    expect.objectContaining({
      updateTried: { version: "2.1.0", hidden: true },
    }),
  );
  expect(mocks.fork).not.toHaveBeenCalled();
  expect(windows.openMainWindow).not.toHaveBeenCalled();
});

it("starts hidden after an update it installed while hidden, only that once", async () => {
  const updateTried = { version: "2.0.0", hidden: true };
  const updated = await restart({
    settings: { updateTried },
    argv: ["--updated"],
  });
  expect(updated.windows.openMainWindow).not.toHaveBeenCalled();
  expect(mocks.saveSettings).toHaveBeenLastCalledWith(
    expect.objectContaining({
      updateTried: { version: "2.0.0", hidden: false },
    }),
  );

  // Opened by hand because the updater never started it.
  vi.useRealTimers();
  const byHand = await restart({ settings: { updateTried } });
  expect(byHand.windows.openMainWindow).toHaveBeenCalledOnce();
});

it("tries each version by itself once, then opens as usual", async () => {
  const { installAlone, windows } = await restart({
    update: READY,
    settings: { updateTried: { version: "2.1.0", hidden: true } },
  });
  await vi.advanceTimersByTimeAsync(10 * MINUTE);

  expect(installAlone).not.toHaveBeenCalled();
  expect(windows.openMainWindow).toHaveBeenCalledOnce();
});

it("opens after 5 seconds when the download is not done", async () => {
  const { installAlone, windows } = await restart({
    firstCheck: new Promise(() => {}),
  });
  await vi.advanceTimersByTimeAsync(4900);
  expect(windows.openMainWindow).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(200);
  expect(windows.openMainWindow).toHaveBeenCalledOnce();
  expect(installAlone).not.toHaveBeenCalled();
});

it("opens at once when someone opens a window during the wait", async () => {
  const { installAlone } = await restart({ firstCheck: new Promise(() => {}) });
  emit("browser-window-created");
  mocks.onUpdate!(READY);
  await vi.advanceTimersByTimeAsync(0);

  expect(mocks.fork).toHaveBeenCalledOnce();
  expect(installAlone).not.toHaveBeenCalled();
});

it("opens a clicked file instead of updating first", async () => {
  mocks.createApi.mockReturnValue({
    session: mocks.session,
    openFile: async () => ({ file: { id: "f1", name: "report.docx" } }),
    folders: async () => ({ folders: [{ id: "root", isFilesRoot: true }] }),
  });
  mocks.answers.open = { path: "/copies/report.docx" };
  const { installAlone } = await restart({
    update: READY,
    argv: ["staaash://open?server=https%3A%2F%2Fdrive.example.test&ticket=t"],
  });

  expect(mocks.openPath).toHaveBeenCalledWith("/copies/report.docx");
  expect(installAlone).not.toHaveBeenCalled();
});

it("installs only after 5 minutes with no window and no files moving", async () => {
  const { installAlone } = await restart();
  mocks.onUpdate!(READY);
  mocks.windowOpen.mockReturnValue(true);
  await vi.advanceTimersByTimeAsync(20 * MINUTE);
  expect(installAlone).not.toHaveBeenCalled();

  mocks.windowOpen.mockReturnValue(false);
  await vi.advanceTimersByTimeAsync(4 * MINUTE);
  engineSays({ state: "syncing", pendingFiles: 2 });
  await vi.advanceTimersByTimeAsync(20 * MINUTE);
  expect(installAlone).not.toHaveBeenCalled();

  engineSays({ state: "syncing", pendingFiles: 1 });
  engineSays({ state: "idle", pendingFiles: 0 });
  await vi.advanceTimersByTimeAsync(4 * MINUTE);
  // The check every minute moves nothing, so it does not start the wait over.
  engineSays({ state: "syncing", pendingFiles: 0 });
  engineSays({ state: "idle", pendingFiles: 0 });
  expect(installAlone).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1.5 * MINUTE);
  expect(installAlone).toHaveBeenCalledExactlyOnceWith(true);
  expect(mocks.stop).toHaveBeenCalled();
});

it("installs at once, window open or not, when the server needs a newer app", async () => {
  mocks.minClientVersion = "2.1.0";
  const { installAlone } = await restart();
  mocks.windowOpen.mockReturnValue(true);
  mocks.onUpdate!(READY);
  await vi.advanceTimersByTimeAsync(10_000);

  expect(installAlone).toHaveBeenCalledExactlyOnceWith(false);
});

it("syncs again when the install fails", async () => {
  const { installAlone } = await restart();
  installAlone.mockResolvedValue(false);
  mocks.onUpdate!(READY);
  await vi.advanceTimersByTimeAsync(20 * MINUTE);

  expect(installAlone).toHaveBeenCalledOnce();
  expect(mocks.fork).toHaveBeenCalledTimes(2);
  expect(mocks.postMessage).toHaveBeenLastCalledWith(
    expect.objectContaining({ type: "configure" }),
  );
});

it("opens a file clicked while sync stops for the install, then updates later", async () => {
  mocks.answers.open = { path: "/copies/report.docx" };
  const { installAlone } = await restart();
  let stopped: (() => void) | undefined;
  mocks.stop.mockImplementationOnce((finish: () => void) => (stopped = finish));
  mocks.onUpdate!(READY);
  while (!stopped) await vi.advanceTimersByTimeAsync(1000);
  openFromLink("report.docx");
  stopped();
  await vi.advanceTimersByTimeAsync(1000);

  expect(mocks.openPath).toHaveBeenCalledWith("/copies/report.docx");
  expect(installAlone).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(6 * MINUTE);
  expect(installAlone).toHaveBeenCalledOnce();
});

it("tries again later when the attempt could not be saved", async () => {
  const { installAlone } = await restart();
  mocks.saveSettings.mockRejectedValueOnce(new Error("disk full"));
  mocks.onUpdate!(READY);
  await vi.advanceTimersByTimeAsync(6 * MINUTE);
  expect(installAlone).not.toHaveBeenCalled();
  expect(mocks.fork).toHaveBeenCalledTimes(2);

  await vi.advanceTimersByTimeAsync(6 * MINUTE);
  expect(installAlone).toHaveBeenCalledOnce();
});
