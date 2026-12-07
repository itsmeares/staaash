import { EventEmitter } from "node:events";
import path from "node:path";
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
  on: vi.fn(),
  openPath: vi.fn(async () => ""),
  exists: vi.fn((_path: string) => false),
  ready: Promise.resolve(),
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
  fetchVersion: async () => ({ version: "2.0.0", minClientVersion: "2.0.0" }),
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
    confirmStopSync: true,
    filesAtOnce: 4,
    theme: "system",
    openFilesPath: null,
    openFilesMove: null,
    filesRootId: null,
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
  expect(to).toBe("/unused-test-data/sync/sync.db");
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
    file.startsWith("/unused-test-data/Open files/"),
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
    "/elsewhere/Staaash open files/a",
    "/unused-test-data/Open files/a",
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
    "/unused-test-data/Open files/a",
    "/elsewhere/Staaash open files/a.moving",
    expect.anything(),
  );
  expect(vi.mocked(fs.rename).mock.calls.at(-1)).toEqual([
    "/elsewhere/Staaash open files/a.moving",
    "/elsewhere/Staaash open files/a",
  ]);
  expect(state().settings.openFilesPath).toBe("/elsewhere/Staaash open files");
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
  expect(vi.mocked(fs.rm)).toHaveBeenCalledWith(
    "/elsewhere/Staaash open files/a.moving",
    { recursive: true, force: true },
  );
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
    from: "/unused-test-data/Open files",
    to: "/elsewhere/Staaash open files",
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
  expect(state().settings.openFilesMove?.to).toBe(
    "/elsewhere/Staaash open files",
  );

  // "a" is already there; only "b" still has to move.
  vi.mocked(fs.readdir).mockResolvedValueOnce(["a", "b"] as never);
  mocks.exists.mockImplementation((file) =>
    [
      "/elsewhere/Staaash open files",
      "/elsewhere/Staaash open files/a",
    ].includes(file),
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
  expect(vi.mocked(fs.mkdir)).toHaveBeenCalledWith(
    "/elsewhere/Staaash open files",
  );
  expect(vi.mocked(fs.mkdir).mock.invocationCallOrder[0]).toBeLessThan(
    vi.mocked(fs.rename).mock.invocationCallOrder[0]!,
  );
  expect(vi.mocked(fs.rename).mock.calls).toEqual([
    ["/unused-test-data/Open files/b", "/elsewhere/Staaash open files/b"],
  ]);
  expect(state().settings.openFilesPath).toBe("/elsewhere/Staaash open files");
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
  expect(state().settings.openFilesPath).toBe("/elsewhere/Staaash open files");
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
  expect(vi.mocked(fs.mkdir)).toHaveBeenCalledWith(
    expect.stringMatching(/^\/elsewhere\/Staaash open files\/[^/]+$/),
    { recursive: false },
  );
});

it("won't move opened files from a place that goes missing while picking", async () => {
  const fs = await import("node:fs/promises");
  await invoke<Promise<unknown>>("move-open-files");
  mocks.exists.mockImplementation(
    (file) => file === "/elsewhere/Staaash open files",
  );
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
  expect(state().settings.openFilesPath).toBe("/elsewhere/Staaash open files");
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
