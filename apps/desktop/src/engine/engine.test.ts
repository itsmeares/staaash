import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  utimesSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { execFileSync } from "node:child_process";
import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vite-plus/test";

import type {
  EngineConfig,
  EngineState,
  EngineStatus,
  Issue,
  SyncPair,
} from "../shared/types";
import { SyncEngine } from "./engine";
import { mtimeMsOf } from "./local";
import * as pairSync from "./pair-sync";

type Reply = (response: ServerResponse) => void;

const json =
  (status: number, body: unknown): Reply =>
  (response) => {
    response.writeHead(status, {
      "content-type": "application/json",
      // The app asks a busy server again; here it needn't wait long.
      "retry-after": "0.001",
    });
    response.end(JSON.stringify(body));
  };
const VERSION_OK = json(200, { version: "2.0.0", minClientVersion: "2.0.0" });
const FEED_OK = json(200, { changes: [], cursor: "1", hasMore: false });
const NO_ANSWER: Reply = (response) => response.socket?.destroy();

let root: string;
let server: Server;
let serverUrl: string;
let replies: { version: Reply; changes: Reply; events?: Reply };
let engine: SyncEngine;
let logged: { stage: string; error: unknown }[];
let emitted: EngineStatus[];
let cancelled: string[];
let onCancel: (() => void) | null;
let onServer: Set<string>;
let inLocked: Set<string>;
/** What the server has in folder "a". */
let inFolderA: object[];
let askedLocked: string[][];
let trashed: string[];

const docsFolder = {
  id: "docs",
  type: "folder",
  parentId: "root-b",
  name: "docs",
  sizeBytes: null,
  contentChecksum: null,
  storageRevision: 1,
  clientModifiedAt: null,
};

const pairOf = (id: string): SyncPair => {
  const localPath = path.join(root, id);
  mkdirSync(localPath);
  return {
    id,
    localPath,
    remoteFolderId: `root-${id}`,
    remoteLabel: id,
    mode: "two-way",
  } as SyncPair;
};

const configOf = (pairs: SyncPair[]): EngineConfig =>
  ({
    serverUrl,
    token: "device-token",
    deviceName: "Test",
    pairs,
    ignore: [],
    minFreeBytes: 0,
    uploadLimitKBps: null,
    downloadLimitKBps: null,
    filesAtOnce: 4,
    paused: false,
  }) as EngineConfig;

/** Runs passes until the first full one has settled. */
const syncOnce = async (pairs: SyncPair[]) => {
  await engine.configure(configOf(pairs));
  await engine.syncNow();
  return engine.status();
};

/** Stops the engine and starts one on the same data, as a restart does. */
const restartEngine = async () => {
  await engine.stop();
  engine = new SyncEngine(
    {
      emit: () => {},
      trash: async () => {},
      watch: async () => () => {},
      log: () => {},
    },
    path.join(root, "data"),
  );
};

/** Makes one pair's saved history unreadable: a real local database failure. */
const breakHistory = (pairId: string) => {
  const db = new DatabaseSync(path.join(root, "data", "sync.db"));
  db.prepare(
    "INSERT INTO base VALUES (?, 'x', 'file', 'r', 1, 'c', ?, 1, '1', NULL)",
  ).run(pairId, 2n ** 60n);
  db.close();
};

it("reports both sides and keeps the last readings after a paused restart", async () => {
  const pair = { ...pairOf("a"), mode: "download" as const };
  writeFileSync(path.join(pair.localPath, "local.txt"), "hello");
  await syncOnce([pair]);
  expect(engine.status().folderSizes.a).toMatchObject({
    server: { bytes: 0 },
    computer: { bytes: 5 },
  });
  await restartEngine();
  await engine.configure({ ...configOf([pair]), paused: true });
  expect(engine.status().folderSizes.a).toMatchObject({
    server: { bytes: 0 },
    computer: { bytes: 5 },
  });
});

it("does not reuse readings from another server", async () => {
  const pair = { ...pairOf("a"), mode: "download" as const };
  writeFileSync(path.join(pair.localPath, "local.txt"), "hello");
  await syncOnce([pair]);
  expect(engine.status().folderSizes.a?.computer?.bytes).toBe(5);
  await engine.configure({
    ...configOf([pair]),
    serverUrl: `${serverUrl}/other`,
    paused: true,
  });
  expect(engine.status().folderSizes.a).toBeUndefined();
  await restartEngine();
  await engine.configure({
    ...configOf([pair]),
    serverUrl: `${serverUrl}/other`,
    paused: true,
  });
  expect(engine.status().folderSizes.a).toBeUndefined();
});

it("keeps the latest readings when paused during a pass", async () => {
  const pair = pairOf("a");
  const { promise: ready, resolve: scanned } = Promise.withResolvers<void>();
  const { promise: held, resolve: finish } = Promise.withResolvers<void>();
  vi.spyOn(pairSync, "syncPair").mockImplementation(async (ctx) => {
    ctx.scanned({
      entries: [
        {
          rel: "local",
          type: "file",
          size: 7,
          mtimeMs: 0,
          ino: "1",
          born: null,
        },
      ],
      excluded: [],
    });
    scanned();
    await held;
    return { issues: [], hold: null, pullAgain: false, retrySoon: false };
  });
  await engine.configure(configOf([pair]));
  const pass = engine.syncNow();
  await ready;
  const pause = engine.configure({ ...configOf([pair]), paused: true });
  finish();
  await pass;
  await pause;
  expect(engine.status().folderSizes.a?.computer?.bytes).toBe(7);
});

it("ends the running transfers when paused, without calling it a failure", async () => {
  const pair = pairOf("a");
  const { promise: running, resolve: started } = Promise.withResolvers<void>();
  vi.spyOn(pairSync, "syncPair").mockImplementation(
    (ctx) =>
      new Promise((_resolve, reject) => {
        // A transfer that only ends when it is told to.
        ctx.signal.addEventListener("abort", () => reject(ctx.signal.reason));
        started();
      }),
  );
  await engine.configure(configOf([pair]));
  const pass = engine.syncNow();
  await running;

  await engine.configure({ ...configOf([pair]), paused: true });
  await pass;

  expect(engine.status().state).toBe("paused");
  expect(engine.status().issues).toEqual([]);
  expect(logged).toEqual([]);
});

const NOTHING_TO_DO = {
  issues: [],
  hold: null,
  pullAgain: false,
  retrySoon: false,
};

it("keeps a folder's transfers going when only waiting files are skipped", async () => {
  const pair = pairOf("a");
  const waitingFiles = {
    next: [{ pairId: "a", rel: "big.mov", direction: "up" as const, bytes: 9 }],
    biggest: [],
  };
  let moving = false;
  let ctx!: pairSync.PairContext;
  const { promise: running, resolve: started } = Promise.withResolvers<void>();
  // Only the first pass hangs; the one after the stop has nothing to do.
  vi.spyOn(pairSync, "syncPair")
    .mockResolvedValue(NOTHING_TO_DO)
    .mockImplementationOnce(
      (each) =>
        new Promise((_resolve, reject) => {
          ctx = each;
          each.attach({
            waitingFiles: () => waitingFiles,
            skip: () => {
              if (moving) return false;
              each.waiting({ files: 0, bytes: 0, uploadBytes: 0 });
              return true;
            },
          });
          each.waiting({ files: 1, bytes: 9, uploadBytes: 9 });
          each.signal.addEventListener("abort", () =>
            reject(each.signal.reason),
          );
          started();
        }),
    );
  await engine.configure(configOf([pair]));
  void engine.syncNow();
  await running;
  expect(engine.status()).toMatchObject({ pendingFiles: 1, waitingFiles });

  // Settings apply at once; the rest of configure() waits for the pass.
  const skipped = engine.configure(
    configOf([{ ...pair, skipPaths: ["big.mov"] }]),
  );
  expect(ctx.signal.aborted).toBe(false);
  expect(ctx.current()).toBe(true);
  // The skipped file leaves the counts at once, not when the next one starts.
  expect(engine.status().pendingFiles).toBe(0);

  // A skipped file that is moving can only be stopped with the pass.
  moving = true;
  const first = ctx;
  const stopped = engine.configure(
    configOf([{ ...pair, skipPaths: ["big.mov", "now.mov"] }]),
  );
  expect(first.signal.aborted).toBe(true);
  await Promise.all([skipped, stopped]);
});

it("stops the folder when a change does more than skip files", async () => {
  const pair = pairOf("a");
  let ctx!: pairSync.PairContext;
  const { promise: running, resolve: started } = Promise.withResolvers<void>();
  const skip = vi.fn(() => true);
  vi.spyOn(pairSync, "syncPair")
    .mockResolvedValue(NOTHING_TO_DO)
    .mockImplementationOnce(
      (each) =>
        new Promise((_resolve, reject) => {
          ctx = each;
          each.attach({
            waitingFiles: () => ({ next: [], biggest: [] }),
            skip,
          });
          each.signal.addEventListener("abort", () =>
            reject(each.signal.reason),
          );
          started();
        }),
    );
  await engine.configure(configOf([{ ...pair, skipPaths: ["old.mov"] }]));
  void engine.syncNow();
  await running;

  // Syncing a file again brings it back, which takes a new scan.
  const changed = engine.configure(
    configOf([{ ...pair, skipPaths: ["new.mov"] }]),
  );
  expect(skip).not.toHaveBeenCalled();
  expect(ctx.signal.aborted).toBe(true);
  await changed;
});

it("does not show pre-transfer readings while a fresh server read is needed", async () => {
  const pair = pairOf("a");
  vi.spyOn(pairSync, "syncPair").mockImplementation(async (ctx) => {
    ctx.scanned({
      entries: [
        {
          rel: "local",
          type: "file",
          size: 7,
          mtimeMs: 0,
          ino: "1",
          born: null,
        },
      ],
      excluded: [],
    });
    return { issues: [], hold: null, pullAgain: true, retrySoon: false };
  });
  await syncOnce([pair]);
  expect(engine.status().folderSizes.a).toEqual({
    server: null,
    computer: null,
  });
});

beforeEach(async () => {
  root = mkdtempSync(path.join(os.tmpdir(), "staaash-engine-"));
  mkdirSync(path.join(root, "data"));
  replies = { version: VERSION_OK, changes: FEED_OK };
  logged = [];
  emitted = [];
  cancelled = [];
  onCancel = null;
  onServer = new Set(["root-a", "root-b"]);
  inLocked = new Set();
  inFolderA = [];
  askedLocked = [];
  trashed = [];
  server = createServer((request, response) => {
    const { pathname, searchParams } = new URL(request.url ?? "", "http://x");
    if (
      request.method === "DELETE" &&
      pathname.startsWith("/api/uploads/sessions/")
    ) {
      cancelled.push(path.basename(pathname));
      onCancel?.();
      return response.writeHead(204).end();
    }
    if (pathname === "/api/sync/locked") {
      let raw = "";
      request.on("data", (chunk) => (raw += chunk));
      request.on("end", () => {
        const { ids } = JSON.parse(raw) as { ids: string[] };
        askedLocked.push(ids);
        json(200, { ids: ids.filter((id) => inLocked.has(id)) })(response);
      });
      return;
    }
    if (pathname === "/api/version") return replies.version(response);
    if (pathname === "/api/sync/changes") return replies.changes(response);
    if (pathname === "/api/sync/events" && replies.events)
      return replies.events(response);
    if (pathname === "/api/sync/snapshot") {
      if (!onServer.has(searchParams.get("folderId") ?? ""))
        return json(404, {})(response);
      const items =
        searchParams.get("folderId") === "root-b" ? [docsFolder] : inFolderA;
      return json(200, { items, changeCursor: "1", next: null })(response);
    }
    return json(404, {})(response);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  serverUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  engine = new SyncEngine(
    {
      emit: (event) => {
        if (event.type === "status")
          emitted.push(structuredClone(event.status));
      },
      trash: async (file) => void trashed.push(file),
      watch: async () => () => {},
      log: (stage, error) => logged.push({ stage, error }),
    },
    path.join(root, "data"),
  );
});

it("does not report an empty server folder when both folders are missing", async () => {
  const pair = pairOf("gone");
  rmSync(pair.localPath, { recursive: true });
  await syncOnce([pair]);
  expect(engine.status().folderSizes.gone).toEqual({
    server: null,
    computer: null,
  });
});

afterEach(async () => {
  await engine.stop();
  vi.restoreAllMocks();
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  rmSync(root, { recursive: true, force: true });
});

it("keeps active transfers in place and retains them while recent transfers fill up", async () => {
  vi.spyOn(pairSync, "syncPair").mockImplementation(async ({ activity }) => {
    const transfer = (rel: string) => ({
      pairId: "a",
      rel,
      direction: "up" as const,
      state: "active" as const,
      bytes: 100,
      doneBytes: 0,
      at: 1,
    });
    const first = transfer("first");
    const second = transfer("second");
    activity(first);
    activity(second);
    activity({ ...first, doneBytes: 50 });
    expect(engine.status().activity.map((item) => item.rel)).toEqual([
      "second",
      "first",
    ]);
    expect(engine.status().pendingBytes).toBe(150);

    activity({ ...second, state: "done", at: 2 });
    for (let i = 0; i < 35; i++) {
      const next = transfer(`file-${i}`);
      activity(next);
      activity({ ...next, state: "done", at: i + 3 });
    }
    let status = engine.status();
    expect(status.activity).toHaveLength(30);
    expect(status.pendingFiles).toBe(1);
    expect(status.pendingBytes).toBe(50);
    expect(status.activity.at(-1)).toMatchObject({
      rel: "first",
      state: "active",
    });
    expect(status.activity[0]).toMatchObject({ rel: "file-34", state: "done" });

    activity({ ...first, state: "failed", at: 40 });
    status = engine.status();
    expect(status.activity[0]).toMatchObject({ rel: "first", state: "failed" });
    expect(status.pendingFiles).toBe(0);
    activity(first);
    expect(
      engine.status().activity.filter((item) => item.rel === "first"),
    ).toEqual([first]);
    return { issues: [], hold: null, pullAgain: false, retrySoon: false };
  });
  await syncOnce([pairOf("a")]);
});

it("marks a file's waiting or failed row done once the file is in sync", async () => {
  vi.spyOn(pairSync, "syncPair").mockImplementation(
    async ({ activity, resolved }) => {
      const row = (rel: string, state: "waiting" | "failed") => ({
        pairId: "a",
        rel,
        direction: "up" as const,
        state,
        bytes: 100,
        doneBytes: 0,
        at: 1,
        reason: "The server is busy. Trying again soon.",
      });
      activity(row("waited.txt", "waiting"));
      activity(row("failed.txt", "failed"));
      activity(row("other.txt", "waiting"));
      // Found on the server already, as a later pass links it.
      resolved("waited.txt");
      resolved("failed.txt");
      return { issues: [], hold: null, pullAgain: false, retrySoon: false };
    },
  );
  await syncOnce([pairOf("a")]);
  const rows = engine.status().activity;
  expect(rows.find((row) => row.rel === "waited.txt")).toMatchObject({
    state: "done",
    reason: undefined,
  });
  expect(rows.find((row) => row.rel === "failed.txt")).toMatchObject({
    state: "done",
  });
  expect(rows.find((row) => row.rel === "other.txt")).toMatchObject({
    state: "waiting",
  });
});

it("counts waiting work, bytes moved and folders not checked yet across a pass", async () => {
  const seen: { pair: string; status: ReturnType<typeof engine.status> }[] = [];
  vi.spyOn(pairSync, "syncPair").mockImplementation(
    async ({ pair, activity, waiting }) => {
      if (pair.id === "a") {
        const file = {
          pairId: "a",
          rel: "big.bin",
          direction: "up" as const,
          state: "active" as const,
          bytes: 100,
          doneBytes: 40,
          at: 1,
        };
        waiting({ files: 3, bytes: 300, uploadBytes: 200 });
        activity(file);
        seen.push({ pair: "a", status: engine.status() });
        activity({ ...file, state: "done", doneBytes: 100, at: 2 });
      }
      seen.push({ pair: pair.id, status: engine.status() });
      return { issues: [], hold: null, pullAgain: false, retrySoon: false };
    },
  );
  await syncOnce([pairOf("a"), pairOf("b")]);
  expect(seen.map(({ pair, status }) => [pair, status])).toEqual([
    [
      "a",
      expect.objectContaining({
        pendingFiles: 4,
        pendingBytes: 360,
        uploadRemainingBytes: 200,
        movedBytes: 40,
        uncheckedFolders: 1,
      }),
    ],
    ["a", expect.objectContaining({ pendingFiles: 3, movedBytes: 100 })],
    [
      "b",
      expect.objectContaining({
        pendingFiles: 0,
        pendingBytes: 0,
        movedBytes: 100,
        uncheckedFolders: 0,
      }),
    ],
  ]);
  expect(engine.status()).toMatchObject({ uncheckedFolders: 0, movedBytes: 0 });
});

const cases: [string, Partial<typeof replies>, EngineState][] = [
  ["the server errors but answers", { changes: json(500, {}) }, "problem"],
  [
    "the server answers the check with an error",
    { changes: json(500, {}), version: json(500, {}) },
    "problem",
  ],
  [
    "a proxy answers for a dead server",
    { changes: json(502, {}), version: json(502, {}) },
    "offline",
  ],
  [
    "the connection drops",
    { changes: json(500, {}), version: NO_ANSWER },
    "offline",
  ],
];

describe("resolved operation issues", () => {
  beforeEach(() => {
    vi.spyOn(engine, "request").mockImplementation(() => {});
  });
  const errorOf = (pairId: string): Issue => ({
    pairId,
    rel: "same.txt",
    source: "operation",
    kind: "quota",
    message: "Storage full",
  });
  const resultOf = (issues: Issue[]) => ({
    issues,
    hold: null,
    pullAgain: false,
    retrySoon: true,
  });

  it.each([false, true])(
    "clears a previous error during the pass, even if another folder goes offline: %s",
    async (offline) => {
      const pairs = [pairOf("a"), pairOf("b")];
      const scan: Issue = {
        ...errorOf("a"),
        source: "scan",
        kind: "error",
        message: "Scan warning",
      };
      const remaining = [scan, errorOf("b")];
      const sync = vi
        .spyOn(pairSync, "syncPair")
        .mockImplementation(async ({ pair }) =>
          resultOf(pair.id === "a" ? [errorOf("a"), scan] : [errorOf("b")]),
        );
      await syncOnce(pairs);
      sync.mockImplementationOnce(async ({ resolved }) => {
        resolved("same.txt");
        expect(engine.status().issues).toEqual(remaining);
        await vi.waitFor(() =>
          expect(emitted.at(-1)?.issues).toEqual(remaining),
        );
        return resultOf([scan]);
      });
      sync.mockImplementationOnce(async () => {
        expect(engine.status().issues).toEqual(remaining);
        if (offline) {
          replies.version = NO_ANSWER;
          throw new Error("Connection dropped");
        }
        return resultOf([errorOf("b")]);
      });
      await engine.syncNow();
      expect(engine.status().issues).toEqual(remaining);
      expect(engine.status().state).toBe(offline ? "offline" : "idle");
    },
  );

  it("ignores resolution and final results after the configuration changes", async () => {
    const pairs = [pairOf("a")];
    const issue = errorOf("a");
    const sync = vi
      .spyOn(pairSync, "syncPair")
      .mockResolvedValue(resultOf([issue]));
    await syncOnce(pairs);
    let configured: Promise<void> | undefined;
    sync.mockImplementationOnce(async ({ resolved }) => {
      configured = engine.configure({ ...configOf(pairs), paused: true });
      resolved("same.txt");
      expect(engine.status().issues).toEqual([issue]);
      return resultOf([]);
    });
    await engine.syncNow();
    await configured;
    expect(engine.status().issues).toEqual([issue]);
    expect(engine.status().state).toBe("paused");
  });

  it.each([false, true])(
    "keeps retrying unresolved files, live stream connected: %s",
    async (live) => {
      if (live)
        replies.events = (response) => {
          response.writeHead(200, { "content-type": "text/event-stream" });
          response.write('data: {"type":"changes","latestSeq":"1"}\n\n');
        };
      const request = vi.spyOn(engine, "request").mockImplementation(() => {});
      vi.spyOn(pairSync, "syncPair").mockResolvedValue(
        resultOf([errorOf("a")]),
      );
      await engine.configure(configOf([pairOf("a")]));
      if (live)
        await vi.waitFor(() => expect(request).toHaveBeenCalledWith(250));
      await engine.syncNow();
      expect(request).toHaveBeenLastCalledWith(live ? 5000 : 60_000);
      expect(engine.status().issues).toEqual([errorOf("a")]);
    },
  );
});

describe("a folder that stopped syncing", () => {
  beforeEach(() => {
    vi.spyOn(engine, "request").mockImplementation(() => {});
  });
  const issueOf = (kind: Issue["kind"]) => expect.objectContaining({ kind });

  /** Starts a pass that stays in the first folder until `finish` is called. */
  const longPass = async () => {
    const { promise: running, resolve: started } =
      Promise.withResolvers<void>();
    const { promise: held, resolve: finish } = Promise.withResolvers<void>();
    vi.spyOn(pairSync, "syncPair").mockImplementation(async () => {
      started();
      await held;
      return NOTHING_TO_DO;
    });
    const pass = engine.syncNow();
    await running;
    return { pass, finish };
  };

  it("takes its warning along when removed, while another folder syncs", async () => {
    const [a, gone] = [pairOf("a"), pairOf("gone")];
    expect((await syncOnce([a, gone])).issues).toEqual([
      issueOf("server-folder-gone"),
    ]);
    const { pass, finish } = await longPass();
    const removed = engine.configure(configOf([a]));
    await vi.waitFor(() => expect(emitted.at(-1)?.issues).toEqual([]));
    finish();
    await Promise.all([pass, removed]);
    expect(engine.status().issues).toEqual([]);
  });

  it("loses its warning once back, before the folders ahead of it finish", async () => {
    const [a, gone, unplugged] = [pairOf("a"), pairOf("gone"), pairOf("b")];
    rmSync(unplugged.localPath, { recursive: true });
    expect((await syncOnce([a, gone, unplugged])).issues).toEqual([
      issueOf("server-folder-gone"),
      issueOf("folder-missing"),
    ]);
    onServer.add("root-gone");
    mkdirSync(unplugged.localPath);
    const { pass, finish } = await longPass();
    expect(engine.status().issues).toEqual([]);
    finish();
    await pass;
  });

  it.each([
    ["the trash", { kind: "trashed" }, { kind: "restored" }],
    ["Locked", { kind: "deleted", reason: "locked" }, { kind: "moved" }],
  ])("syncs again after coming back from %s", async (_place, out, back) => {
    const feed = (change: object, cursor: string) =>
      json(200, {
        changes: [
          {
            itemId: "root-a",
            itemType: "folder",
            parentId: "files",
            name: "a",
            storageRevision: 1,
            ...change,
          },
        ],
        cursor,
        hasMore: false,
      });
    await syncOnce([pairOf("a")]);
    replies.changes = feed(out, "2");
    await engine.syncNow();
    expect(engine.status().issues).toEqual([issueOf("server-folder-gone")]);
    replies.changes = feed(back, "3");
    await engine.syncNow();
    expect(engine.status().issues).toEqual([]);
  });
});

describe("what the engine says when a pass fails", () => {
  it.each(cases)("when %s", async (_name, reply, state) => {
    replies = { ...replies, ...reply };
    const status = await syncOnce([pairOf("a")]);
    expect(status.state).toBe(state);
    expect(logged.map((each) => each.stage)).toEqual([
      "reading server changes",
    ]);
  });

  it("does not blame the server for a local database failure", async () => {
    const pair = pairOf("a");
    breakHistory("a");
    const status = await syncOnce([pair]);
    expect(status.state).toBe("problem");
    const [first] = logged;
    expect(first?.stage).toBe("sync folder a");
    expect(first?.error).toMatchObject({ code: "ERR_OUT_OF_RANGE" });
  });

  it("clears the problem once a pass works", async () => {
    replies.changes = json(500, {});
    expect(await syncOnce([pairOf("a")])).toMatchObject({
      state: "problem",
      needsReview: false,
    });
    replies.changes = json(503, { code: "STORAGE_RECOVERY_REQUIRED" });
    await engine.syncNow();
    expect(engine.status()).toMatchObject({
      state: "problem",
      needsReview: true,
    });
    replies.changes = FEED_OK;
    await engine.syncNow();
    expect(engine.status()).toMatchObject({
      state: "idle",
      needsReview: false,
    });
  });
});

describe("one failing folder", () => {
  it("does not stop the next one", async () => {
    const a = pairOf("a");
    const b = pairOf("b");
    breakHistory("a");
    const status = await syncOnce([a, b]);
    expect(existsSync(path.join(b.localPath, "docs"))).toBe(true);
    expect(status.state).toBe("problem");
    expect(status.issues).toEqual([
      expect.objectContaining({ pairId: "a", kind: "error", rel: "" }),
    ]);
  });

  it("ends the pass when the server is gone too", async () => {
    const a = pairOf("a");
    const b = pairOf("b");
    await syncOnce([a, b]);
    rmSync(path.join(b.localPath, "docs"), { recursive: true, force: true });
    breakHistory("a");
    replies.version = NO_ANSWER;
    await engine.syncNow();
    expect(engine.status().state).toBe("offline");
    expect(existsSync(path.join(b.localPath, "docs"))).toBe(false);
  });
});

describe("a new snapshot after the change history ran out", () => {
  it("keeps a backed up file that went into Locked meanwhile", async () => {
    const pair = { ...pairOf("a"), mode: "upload" as const };
    await syncOnce([pair]);
    const file = path.join(pair.localPath, "photo.jpg");
    writeFileSync(file, "private");
    const stats = statSync(file, { bigint: true });
    const db = new DatabaseSync(path.join(root, "data", "sync.db"));
    db.prepare(
      "INSERT INTO base VALUES ('a', 'photo.jpg', 'file', 'photo-id', 1, 'c', ?, ?, ?, NULL)",
    ).run(Number(stats.size), mtimeMsOf(stats), String(stats.ino));
    inLocked.add("photo-id");
    let expired = true;
    replies.changes = (response) => {
      if (!expired) return FEED_OK(response);
      expired = false;
      json(410, {})(response);
    };

    await engine.syncNow();

    expect(askedLocked).toEqual([["photo-id"]]);
    expect(db.prepare("SELECT pairId, rel FROM locked_away").all()).toEqual([
      { pairId: "a", rel: "photo.jpg" },
    ]);
    db.close();
    expect(engine.status()).toMatchObject({ state: "idle", issues: [] });
    expect(existsSync(file)).toBe(true);
  });
});

describe("a drive that went back to a backup", () => {
  /** A synced file that is gone from the server's next snapshot. */
  const syncedBefore = async (
    restored: boolean,
    { opened = false, locked = false } = {},
  ) => {
    if (locked) inLocked.add("photo-id");
    const pair = { ...pairOf("a"), mode: "two-way" as const, opened };
    await syncOnce([pair]);
    const file = path.join(pair.localPath, "photo.jpg");
    writeFileSync(file, "made after the backup");
    // Old enough to be sent at once.
    utimesSync(file, 1_700_000_000, 1_700_000_000);
    const stats = statSync(file, { bigint: true });
    const db = new DatabaseSync(path.join(root, "data", "sync.db"));
    db.prepare(
      "INSERT INTO base VALUES ('a', 'photo.jpg', 'file', 'photo-id', 1, 'c', ?, ?, ?, NULL)",
    ).run(Number(stats.size), mtimeMsOf(stats), String(stats.ino));
    if (opened)
      db.prepare("INSERT INTO opened VALUES ('photo-id', ?)").run(Date.now());
    let expired = true;
    replies.changes = (response) => {
      if (!expired) return FEED_OK(response);
      expired = false;
      json(410, { details: restored ? { restored: true } : undefined })(
        response,
      );
    };
    await engine.syncNow();
    const known = db.prepare("SELECT rel FROM base").all();
    db.close();
    return { known };
  };

  it("keeps a file the backup does not have", async () => {
    const { known } = await syncedBefore(true);
    expect(trashed).toEqual([]);
    // Not taken for synced anymore, so it goes up as a new file.
    expect(known).toEqual([]);
  });

  it("still syncs an opened file the backup does not have", async () => {
    await syncedBefore(true, { opened: true });
    expect(trashed).toEqual([]);
    expect(engine.status().activity).toContainEqual(
      expect.objectContaining({ rel: "photo.jpg", direction: "up" }),
    );
  });

  it("never sends a file back that the backup has in Locked", async () => {
    await syncedBefore(true, { locked: true });
    expect(trashed).toEqual([]);
    expect(engine.status()).toMatchObject({ state: "idle", issues: [] });
    expect(engine.status().activity).toEqual([]);
  });

  /** A file on both sides goes into Locked before this computer compared it. */
  const lockedEarly = async (restored: boolean, onServerSize?: number) => {
    const pair = pairOf("a");
    if (restored) await syncOnce([pair]);
    const file = path.join(pair.localPath, "photo.jpg");
    writeFileSync(file, "private");
    utimesSync(file, 1_700_000_000, 1_700_000_000);
    const item = {
      parentId: "root-a",
      name: "photo.jpg",
      sizeBytes: onServerSize ?? statSync(file).size,
      contentChecksum: "c",
      storageRevision: 1,
      clientModifiedAt: null,
    };
    inFolderA = [{ ...item, id: "photo-id", type: "file" }];
    const locked = json(200, {
      changes: [
        {
          ...item,
          itemId: "photo-id",
          itemType: "file",
          storageRevision: 2,
          kind: "deleted",
          reason: "locked",
        },
      ],
      cursor: "2",
      hasMore: false,
    });
    const answers = [
      ...(restored ? [json(410, { details: { restored: true } })] : []),
      locked,
    ];
    replies.changes = (response) => (answers.shift() ?? FEED_OK)(response);
    await syncOnce([pair]);
    expect(trashed).toEqual([]);
    expect(existsSync(file)).toBe(true);
    return engine.status().activity;
  };

  it.each([
    ["right after a restore", true],
    ["before the first sync is done", false],
  ])(
    "never sends a file back that goes into Locked %s",
    async (_, restored) => {
      expect(await lockedEarly(restored)).toEqual([]);
    },
  );

  it("still sends another file at the path of one in Locked", async () => {
    expect(await lockedEarly(true, 1)).toContainEqual(
      expect.objectContaining({ rel: "photo.jpg", direction: "up" }),
    );
  });

  it("ends the pass when there is no folder to start over from", async () => {
    let asked = 0;
    replies.changes = (response) => {
      asked += 1;
      // Gives up in the end, so a loop fails this test instead of hanging it.
      if (asked > 5) return FEED_OK(response);
      json(410, { details: { restored: true } })(response);
    };
    await syncOnce([]);
    // One per pass; a second pass may have started by now.
    expect(asked).toBeLessThan(5);
    // A folder added after that still syncs.
    replies.changes = FEED_OK;
    const pair = pairOf("b");
    await syncOnce([pair]);
    expect(existsSync(path.join(pair.localPath, "docs"))).toBe(true);
  });

  it("still deletes a file that was deleted on the server", async () => {
    await syncedBefore(false);
    expect(trashed).toHaveLength(1);
  });
});

describe("unfinished uploads", () => {
  /** An upload the app started and has not finished, as it saves one. */
  const pending = (pairId: string, rel: string, sessionId: string) => {
    const db = new DatabaseSync(path.join(root, "data", "sync.db"));
    db.prepare("INSERT INTO upload VALUES (?, ?, ?, 1, 1, 't')").run(
      pairId,
      rel,
      sessionId,
    );
    db.close();
  };
  const left = () => {
    const db = new DatabaseSync(path.join(root, "data", "sync.db"));
    const rows = db.prepare("SELECT sessionId FROM upload").all();
    db.close();
    return rows.map((row) => row.sessionId);
  };

  it("cancels one whose folder the pair now leaves out", async () => {
    const pair = { ...pairOf("a"), skipPaths: ["Videos/raw"] } as SyncPair;
    mkdirSync(path.join(pair.localPath, "Videos", "raw"), { recursive: true });
    writeFileSync(path.join(pair.localPath, "Videos", "raw", "big.mov"), "x");
    pending("a", "Videos/raw/big.mov", "skipped");
    await syncOnce([pair]);
    expect(cancelled).toEqual(["skipped"]);
    expect(left()).toEqual([]);
  });

  it("cancels one whose own path the pair now leaves out", async () => {
    const pair = { ...pairOf("a"), skipPaths: ["Videos/big.mov"] } as SyncPair;
    mkdirSync(path.join(pair.localPath, "Videos"), { recursive: true });
    writeFileSync(path.join(pair.localPath, "Videos", "big.mov"), "x");
    pending("a", "Videos/big.mov", "skipped-file");
    await syncOnce([pair]);
    expect(cancelled).toEqual(["skipped-file"]);
    expect(left()).toEqual([]);
  });

  it("cancels one whose name an ignore rule now matches", async () => {
    const pair = pairOf("a");
    writeFileSync(path.join(pair.localPath, "big.mov"), "x");
    pending("a", "big.mov", "ignored");
    await engine.configure({ ...configOf([pair]), ignore: ["*.mov"] });
    await engine.syncNow();
    expect(cancelled).toEqual(["ignored"]);
  });

  it("cancels one under a server folder the pair now leaves out", async () => {
    const pair = {
      ...pairOf("b"),
      skipFolders: [{ id: "docs", label: "docs" }],
    } as SyncPair;
    mkdirSync(path.join(pair.localPath, "docs"));
    writeFileSync(path.join(pair.localPath, "docs", "big.mov"), "x");
    pending("b", "docs/big.mov", "skipped-on-server");
    await syncOnce([pair]);
    expect(cancelled).toEqual(["skipped-on-server"]);
  });

  it("cancels one whose path is now a folder", async () => {
    const pair = pairOf("a");
    mkdirSync(path.join(pair.localPath, "big.bin"));
    pending("a", "big.bin", "now-a-folder");
    await syncOnce([pair]);
    expect(cancelled).toEqual(["now-a-folder"]);
  });

  it.skipIf(process.platform === "win32")(
    "cancels one whose path is now a pipe",
    async () => {
      const pair = pairOf("a");
      execFileSync("mkfifo", [path.join(pair.localPath, "big.bin")]);
      pending("a", "big.bin", "now-a-pipe");
      await syncOnce([pair]);
      expect(cancelled).toEqual(["now-a-pipe"]);
    },
  );

  it("still cancels while another folder fails to sync", async () => {
    const a = pairOf("a");
    breakHistory("a");
    pending("removed", "big.bin", "removed-folder");
    const status = await syncOnce([a]);
    expect(status.state).toBe("problem");
    expect(cancelled).toEqual(["removed-folder"]);
  });

  it("stops cancelling once the settings change", async () => {
    const pair = pairOf("a");
    writeFileSync(path.join(pair.localPath, "a.mov"), "x");
    writeFileSync(path.join(pair.localPath, "b.mov"), "x");
    pending("a", "a.mov", "first");
    pending("a", "b.mov", "second");
    // The rule that left both out is gone before the second is cancelled.
    let changed: Promise<void> | undefined;
    onCancel = () => {
      onCancel = null;
      changed = engine.configure(configOf([pair]));
    };
    await engine.configure({ ...configOf([pair]), ignore: ["*.mov"] });
    await engine.syncNow();
    await changed;
    expect(cancelled).toHaveLength(1);
    expect(left()).toHaveLength(1);
  });

  it.skipIf(process.platform === "win32")(
    "cancels one whose folder is now a link",
    async () => {
      const pair = pairOf("a");
      const elsewhere = path.join(root, "elsewhere");
      mkdirSync(elsewhere);
      writeFileSync(path.join(elsewhere, "big.bin"), "x");
      symlinkSync(elsewhere, path.join(pair.localPath, "videos"));
      pending("a", "videos/big.bin", "behind-a-link");
      await syncOnce([pair]);
      expect(cancelled).toEqual(["behind-a-link"]);
    },
  );

  // Windows reports a path under a file as not found, which really is gone.
  it.skipIf(process.platform === "win32")(
    "keeps one it cannot check and still cancels the rest",
    async () => {
      const pair = pairOf("a");
      // A file where a folder should be: checking the path fails, not "gone".
      writeFileSync(path.join(pair.localPath, "notes"), "x");
      pending("a", "notes/inner.bin", "unreadable");
      pending("a", "deleted.bin", "gone");
      const status = await syncOnce([pair]);
      expect(cancelled).toEqual(["gone"]);
      expect(left()).toEqual(["unreadable"]);
      expect(status.state).not.toBe("problem");
      expect(logged.map((entry) => entry.stage)).toContain(
        "checking the upload of notes/inner.bin",
      );
    },
  );
});
