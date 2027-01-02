import { createHash } from "node:crypto";
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vite-plus/test";

import type { Activity } from "../shared/types";
import { ApiError, createApi, type SmallFile } from "./api";
import * as local from "./local";
import { pathKey } from "./names";
import {
  type PairContext,
  type RunningPass,
  syncPair,
  type Waiting,
} from "./pair-sync";
import { RemoteTree } from "./remote";
import { Store } from "./store";
import { lanes, SMALL_UPLOAD_BYTES, Throttle, UploadMeter } from "./transfer";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

const quota = () =>
  new ApiError(413, "Quota full", "USER_STORAGE_QUOTA_EXCEEDED");

/** Every file name sent, request after request. */
const sentNames = (r: {
  start: { mock: { calls: [string, SmallFile[]][] } };
}) => r.start.mock.calls.flatMap(([, files]) => files.map((file) => file.name));

/** Written a while ago, so the engine treats the file as finished. */
const longAgo = () => new Date(Date.now() - 60_000);
const writeOld = async (file: string, content: string | Buffer) => {
  await writeFile(file, content);
  await utimes(file, longAgo(), longAgo());
};

const rig = async (names = ["a.txt", "b.txt"]) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "staaash-pair-"));
  const directory = path.join(root, "files");
  await mkdir(directory);
  const store = new Store(path.join(root, "sync.db"));
  cleanups.push(async () => {
    store.close();
    await rm(root, { recursive: true, force: true });
  });
  for (const name of names) {
    await writeOld(path.join(directory, name), name);
  }
  const api = createApi("http://unused.invalid", "fake-token");
  const failures = new Map<string, ApiError[]>();
  // A refusal queued for any file of a request refuses the whole request.
  const start = vi
    .spyOn(api, "uploadSmall")
    .mockImplementation(async (folderId, files) => {
      for (const file of files) {
        const error = failures.get(file.name)?.shift();
        if (error) throw error;
      }
      return files.map((file) => ({
        id: `remote-${file.name}`,
        folderId,
        name: file.name,
        sizeBytes: file.body.length,
        storageRevision: 1,
        clientModifiedAt: new Date(file.modifiedAt).toISOString(),
      }));
    });
  const activity: Activity[] = [];
  const waiting: Waiting[] = [];
  const passes: RunningPass[] = [];
  const tree = new RemoteTree(store, new Set(["root"]));
  const ctx = {
    api,
    store,
    tree,
    pair: {
      id: root,
      localPath: directory,
      remoteFolderId: "root",
      remoteLabel: "Fake folder",
      mode: "two-way",
    },
    deviceName: "Fake PC",
    ignore: () => false,
    windowsNamesOnly: true,
    keepsVersions: true,
    minFreeBytes: 0,
    filesAtOnce: 4,
    uploads: new Throttle(null),
    uploadMeter: new UploadMeter(() => {}),
    downloads: new Throttle(null),
    trash: async () => {
      throw new Error("Unexpected trash");
    },
    activity: (update) => activity.push({ ...update }),
    waiting: (each) => waiting.push(each),
    attach: (pass) => passes.push(pass),
    scanned: () => {},
    resolved: vi.fn<(rel: string) => void>(),
    notify: () => {},
    log: vi.fn<(stage: string, error: unknown) => void>(),
    current: () => true,
    signal: new AbortController().signal,
    full: { size: Infinity, message: null as string | null },
  } satisfies PairContext;
  return {
    ctx,
    start,
    failures,
    store,
    tree,
    directory,
    activity,
    waiting,
    passes,
  };
};

it.each([
  quota(),
  new ApiError(507, "Staging full", "UPLOAD_STORAGE_CAPACITY_EXCEEDED"),
])("waits for the next pass while the server is full: $code", async (error) => {
  const names = Array.from({ length: 20 }, (_, i) => `f${i + 10}.txt`);
  const r = await rig(names);
  const fake = r.start.getMockImplementation();
  let full = true;
  r.start.mockImplementation(async (...args) => {
    if (full) throw error;
    return fake!(...args);
  });
  const first = await syncPair(r.ctx);
  expect(r.start.mock.calls.length).toBeGreaterThan(0);
  // The group, refused as a whole, then a lane's worth of files alone.
  expect(r.start.mock.calls.length).toBeLessThanOrEqual(
    1 + lanes(4).smallUploads,
  );
  expect(first.retrySoon).toBe(false);
  expect(first.issues).toEqual([
    expect.objectContaining({ rel: "", source: "scan", kind: "quota" }),
  ]);
  expect(r.ctx.resolved).not.toHaveBeenCalled();
  // Tried again on its own: waiting, with the server's reason in the log.
  expect(r.activity.at(-1)).toMatchObject({
    state: "waiting",
    reason: expect.stringMatching(
      /^(Your storage on the server is full|The server is out of space)\./,
    ),
  });
  expect(r.ctx.log).toHaveBeenCalledWith(
    expect.stringMatching(/^the server refused f\d+\.txt$/),
    error,
  );

  full = false;
  r.ctx.full = { size: Infinity, message: null };
  const second = await syncPair(r.ctx);
  expect(second.issues).toEqual([]);
  expect(r.store.baseEntries(r.ctx.pair.id)).toHaveLength(names.length);
});

// Windows can't hold these names, and links there need extra rights.
it.skipIf(process.platform === "win32")(
  "uploads only names the server keeps, and lists links apart",
  async () => {
    const r = await rig(["a:b.txt", "plain.txt"]);
    await symlink(
      path.join(r.directory, "plain.txt"),
      path.join(r.directory, "shortcut"),
    );
    const strict = await syncPair(r.ctx);
    expect(sentNames(r)).toEqual(["plain.txt"]);
    expect(strict.issues).toHaveLength(2);
    expect(strict.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ rel: "a:b.txt", kind: "error" }),
        expect.objectContaining({ rel: "shortcut", kind: "link" }),
      ]),
    );

    const open = await syncPair({ ...r.ctx, windowsNamesOnly: false });
    expect(sentNames(r)).toEqual(["plain.txt", "a:b.txt"]);
    expect(open.issues).toEqual([
      expect.objectContaining({ rel: "shortcut", kind: "link" }),
    ]);
  },
);

it.each([1, 20])(
  "sends a folder's small files together, at most %i files at once",
  async (filesAtOnce) => {
    const names = Array.from({ length: 100 }, (_, i) => `f${i + 100}.txt`);
    const r = await rig(names);
    const fake = r.start.getMockImplementation()!;
    const limit = lanes(filesAtOnce).smallUploads;
    let running = 0;
    let most = 0;
    const { promise: overlap, resolve: overlapped } =
      Promise.withResolvers<void>();
    r.start.mockImplementation(async (...args) => {
      most = Math.max(most, ++running);
      if (running > 1) overlapped();
      // Holds a request until a second one runs, so the check does not
      // depend on how fast each group reads its files.
      const wait = (ms: number) =>
        new Promise((resolve) => setTimeout(resolve, ms));
      await (limit > 1 ? Promise.race([overlap, wait(1000)]) : wait(5));
      running -= 1;
      return fake(...args);
    });
    await syncPair({ ...r.ctx, filesAtOnce });
    expect(
      r.start.mock.calls.map(([, files]) => files.length).sort((a, b) => b - a),
    ).toEqual([32, 32, 32, 4]);
    expect(new Set(sentNames(r))).toEqual(new Set(names));
    expect(r.store.baseEntries(r.ctx.pair.id)).toHaveLength(100);
    expect(most).toBeLessThanOrEqual(limit);
    expect(most).toBeGreaterThanOrEqual(Math.min(limit, 2));
  },
);

const serverFile = (
  r: Awaited<ReturnType<typeof rig>>,
  name: string,
  bytes = Buffer.from(`server ${name}`),
) => {
  r.tree.set({
    id: name,
    type: "file",
    parentId: "root",
    name,
    size: bytes.length,
    checksum: createHash("sha256").update(bytes).digest("hex"),
    rev: 1,
    modifiedAt: null,
  });
  return bytes;
};

it("reports every planned transfer until it starts, not just the running ones", async () => {
  const names = Array.from({ length: 20 }, (_, i) => `f${i + 10}.txt`);
  const r = await rig(names);
  const bytes = Buffer.from("from the server");
  serverFile(r, "down.txt", bytes);
  vi.spyOn(r.ctx.api, "download").mockImplementation(async () =>
    new Blob([bytes]).stream(),
  );
  await syncPair(r.ctx);
  const uploadBytes = names.join("").length;
  expect(r.waiting[0]).toEqual({
    files: 21,
    bytes: uploadBytes + bytes.length,
    uploadBytes,
  });
  expect(r.waiting.at(-1)).toEqual({ files: 0, bytes: 0, uploadBytes: 0 });
  const files = r.waiting.map((each) => each.files);
  // Only goes down as transfers start.
  expect(files.slice(1).every((count, i) => count <= files[i]!)).toBe(true);
});

// Windows and macOS disks treat "Probe" and "probe" as one name; Linux does not.
const diskFoldsCase = async (directory: string, skip: () => never) => {
  const probe = path.join(path.dirname(directory), "Case-Probe");
  await writeFile(probe, "");
  const folds = await readFile(probe.toLowerCase()).then(
    () => true,
    () => false,
  );
  // The engine folds case on every macOS disk, even a case-sensitive one.
  if (folds !== (pathKey(probe) === pathKey(probe.toLowerCase()))) skip();
  return folds;
};

it("downloads server files that differ only in letter case only where the disk keeps them apart", async ({
  skip,
}) => {
  const r = await rig([]);
  const upper = serverFile(r, "Report.txt");
  const lower = serverFile(r, "report.txt");
  const download = vi
    .spyOn(r.ctx.api, "download")
    .mockImplementation(async (id) =>
      new Blob([id === "Report.txt" ? upper : lower]).stream(),
    );
  const result = await syncPair(r.ctx);
  if (await diskFoldsCase(r.directory, skip)) {
    expect(result.issues).toEqual(
      ["Report.txt", "report.txt"].map((rel) =>
        expect.objectContaining({
          rel,
          kind: "invalid-name",
          message: expect.stringContaining("only in letter case"),
        }),
      ),
    );
    expect(download).not.toHaveBeenCalled();
    expect(await readdir(r.directory)).toEqual([]);
  } else {
    expect(result.issues).toEqual([]);
    expect(await readFile(path.join(r.directory, "Report.txt"))).toEqual(upper);
    expect(await readFile(path.join(r.directory, "report.txt"))).toEqual(lower);
  }
});

it("links a local file to the server file of the same name in other letter case where the disk folds case", async ({
  skip,
}) => {
  const r = await rig(["Notes.txt"]);
  const bytes = serverFile(r, "notes.txt", Buffer.from("Notes.txt"));
  const download = vi
    .spyOn(r.ctx.api, "download")
    .mockImplementation(async () => new Blob([bytes]).stream());
  const result = await syncPair(r.ctx);
  expect(result.issues).toEqual([]);
  if (await diskFoldsCase(r.directory, skip)) {
    expect(r.start).not.toHaveBeenCalled();
    expect(download).not.toHaveBeenCalled();
    expect(r.store.baseEntries(r.ctx.pair.id)).toEqual([
      expect.objectContaining({ remoteId: "notes.txt" }),
    ]);
    expect(await readdir(r.directory)).toEqual(["Notes.txt"]);
  } else {
    expect(sentNames(r)).toEqual(["Notes.txt"]);
    expect(download).toHaveBeenCalledWith("notes.txt", expect.anything());
    expect((await readdir(r.directory)).sort()).toEqual([
      "Notes.txt",
      "notes.txt",
    ]);
  }
});

it("leaves a skipped path alone on both sides and syncs the rest", async () => {
  const r = await rig(["a.txt"]);
  await mkdir(path.join(r.directory, "Raw"));
  await writeFile(path.join(r.directory, "Raw", "mine.txt"), "mine");
  r.tree.set({
    id: "raw",
    type: "folder",
    parentId: "root",
    name: "Raw",
    size: null,
    checksum: null,
    rev: 1,
    modifiedAt: null,
  });
  r.tree.set({
    id: "theirs",
    type: "file",
    parentId: "raw",
    name: "theirs.txt",
    size: 6,
    checksum: createHash("sha256").update("theirs").digest("hex"),
    rev: 1,
    modifiedAt: null,
  });
  const download = vi.spyOn(r.ctx.api, "download");
  const ctx = { ...r.ctx, pair: { ...r.ctx.pair, skipPaths: ["Raw"] } };
  const result = await syncPair(ctx);
  expect(result.issues).toEqual([]);
  expect(sentNames(r)).toEqual(["a.txt"]);
  expect(download).not.toHaveBeenCalled();
  expect(r.store.baseEntries(ctx.pair.id).map((entry) => entry.rel)).toEqual([
    "a.txt",
  ]);
  expect(
    await readFile(path.join(r.directory, "Raw", "mine.txt"), "utf8"),
  ).toBe("mine");
});

it("leaves a synced file alone once its path is skipped", async () => {
  const r = await rig(["a.txt", "b.txt"]);
  await syncPair(r.ctx);
  const uploads = r.start.mock.calls.length;
  await writeFile(path.join(r.directory, "a.txt"), "changed");
  const ctx = { ...r.ctx, pair: { ...r.ctx.pair, skipPaths: ["a.txt"] } };
  const result = await syncPair(ctx);
  expect(result.issues).toEqual([]);
  // The trash in the rig throws, so nothing was deleted on either side.
  expect(r.start.mock.calls.length).toBe(uploads);
  expect(await readFile(path.join(r.directory, "a.txt"), "utf8")).toBe(
    "changed",
  );
});

it("names a file the trash would not take, and syncs the others", async () => {
  const r = await rig(["a.txt", "b.txt"]);
  await syncPair(r.ctx);
  r.tree.removeSubtree("remote-a.txt");
  await writeOld(path.join(r.directory, "c.txt"), "new");

  const { issues } = await syncPair(r.ctx);
  expect(issues).toEqual([
    expect.objectContaining({
      rel: "a.txt",
      kind: "error",
      message: expect.stringContaining("to the trash"),
    }),
  ]);
  expect(await readFile(path.join(r.directory, "a.txt"), "utf8")).toBe("a.txt");
  expect(sentNames(r)).toContain("c.txt");

  // Gone by hand, or there is a trash now.
  const trashed: string[] = [];
  const ctx = {
    ...r.ctx,
    trash: async (file: string) => {
      trashed.push(file);
      await rm(file);
    },
  };
  expect((await syncPair(ctx)).issues).toEqual([]);
  await syncPair(ctx);
  expect(trashed).toEqual([path.join(r.directory, "a.txt")]);
  expect(sentNames(r).filter((name) => name === "a.txt")).toHaveLength(1);
});

it("lists the next and the biggest waiting files, up to 100 each", async () => {
  const names = Array.from({ length: 150 }, (_, i) => `f${i + 100}.txt`);
  const r = await rig(names);
  for (const [i, name] of names.entries()) {
    await writeFile(path.join(r.directory, name), "x".repeat(i + 1));
  }
  await writeFile(
    path.join(r.directory, "big.mov"),
    Buffer.alloc(SMALL_UPLOAD_BYTES + 1),
  );
  let lists: ReturnType<RunningPass["waitingFiles"]> | undefined;
  await syncPair({
    ...r.ctx,
    waiting: () => {
      lists ??= r.passes[0]!.waitingFiles();
    },
    // Only the plan is needed; nothing starts once it is made.
    current: () => lists === undefined,
  });
  const { next, biggest } = lists!;
  expect(next).toHaveLength(100);
  expect(biggest).toHaveLength(100);
  expect(biggest[0]).toEqual({
    pairId: r.ctx.pair.id,
    rel: "big.mov",
    direction: "up",
    bytes: SMALL_UPLOAD_BYTES + 1,
  });
  const sizes = biggest.map((each) => each.bytes);
  expect(sizes).toEqual([...sizes].sort((a, b) => b - a));
  expect(biggest.at(-1)?.rel).toBe("f151.txt");
  // Big uploads have their own lane, so the video starts with the first photos.
  expect(next.slice(0, 3).map((each) => each.rel)).toEqual([
    "big.mov",
    "f100.txt",
    "f101.txt",
  ]);
});

it("takes newly skipped files out of the line and syncs the rest", async () => {
  const r = await rig(["a.txt", "b.txt"]);
  await mkdir(path.join(r.directory, "Raw"));
  await writeFile(path.join(r.directory, "Raw", "mine.txt"), "mine");
  let asked = false;
  let skipped: boolean | undefined;
  let after: ReturnType<RunningPass["waitingFiles"]> | undefined;
  const result = await syncPair({
    ...r.ctx,
    waiting: (each) => {
      r.waiting.push(each);
      if (asked) return;
      asked = true;
      skipped = r.passes[0]!.skip({
        ...r.ctx.pair,
        skipPaths: ["Raw", "b.txt"],
      });
      after = r.passes[0]!.waitingFiles();
    },
  });
  expect(skipped).toBe(true);
  expect(after?.next.map((each) => each.rel)).toEqual(["a.txt"]);
  expect(r.waiting[1]).toEqual({ files: 1, bytes: 5, uploadBytes: 5 });
  expect(result.issues).toEqual([]);
  expect(sentNames(r)).toEqual(["a.txt"]);
  expect(r.store.baseEntries(r.ctx.pair.id).map((entry) => entry.rel)).toEqual([
    "a.txt",
  ]);
  expect(await readFile(path.join(r.directory, "b.txt"), "utf8")).toBe("b.txt");
});

it("leaves a file skipped during the scan out of the line", async () => {
  const r = await rig(["a.txt", "b.txt"]);
  let skipped = false;
  let before: ReturnType<RunningPass["waitingFiles"]> | undefined;
  let queued: Waiting | undefined;
  let listed: string[] | undefined;
  await syncPair({
    ...r.ctx,
    // The scan is done but the plan is not made yet.
    scanned: () => {
      before = r.passes[0]!.waitingFiles();
      skipped = r.passes[0]!.skip({ ...r.ctx.pair, skipPaths: ["b.txt"] });
    },
    waiting: (each) => {
      if (!skipped || queued || each.files === 0) return;
      queued = each;
      listed = r.passes[0]!.waitingFiles().next.map((file) => file.rel);
    },
  });
  expect(before).toEqual({ next: [], biggest: [] });
  expect(queued).toEqual({ files: 1, bytes: 5, uploadBytes: 5 });
  expect(listed).toEqual(["a.txt"]);
  expect(sentNames(r)).toEqual(["a.txt"]);
});

it("will not skip a file while it uploads", async () => {
  const r = await rig(["a.txt"]);
  const upload = r.start.getMockImplementation()!;
  let skipped: boolean | undefined;
  r.start.mockImplementation(async (...args) => {
    skipped = r.passes[0]!.skip({ ...r.ctx.pair, skipPaths: ["a.txt"] });
    return upload(...args);
  });
  await syncPair(r.ctx);
  expect(skipped).toBe(false);
});

it("shows one server-full issue per folder when both limits refuse", async () => {
  const r = await rig(["a.txt", "b.txt"]);
  r.failures.set("a.txt", [quota()]);
  r.failures.set("b.txt", [
    new ApiError(507, "Staging full", "UPLOAD_STORAGE_CAPACITY_EXCEEDED"),
  ]);
  const result = await syncPair(r.ctx);
  expect(result.issues).toEqual([
    expect.objectContaining({ rel: "", kind: "quota" }),
  ]);
});

it("keeps uploading smaller files and downloading while the server is full", async () => {
  const r = await rig(["small.txt"]);
  const big = path.join(r.directory, "big.bin");
  await writeOld(big, Buffer.alloc(10_000));
  const fake = r.start.getMockImplementation();
  r.start.mockImplementation(async (folderId, files) => {
    if (files.some((file) => file.body.length > 100)) throw quota();
    return fake!(folderId, files);
  });
  const bytes = Buffer.from("from the server");
  serverFile(r, "down.txt", bytes);
  vi.spyOn(r.ctx.api, "download").mockImplementation(async () =>
    new Blob([bytes]).stream(),
  );
  const result = await syncPair(r.ctx);
  // Refused with small.txt, then alone.
  expect(sentNames(r).filter((name) => name === "big.bin")).toHaveLength(2);
  expect(
    r.start.mock.calls.map(([, files]) => files.map((f) => f.name)),
  ).toContainEqual(["big.bin"]);
  expect(result.retrySoon).toBe(false);
  expect(result.issues).toEqual([
    expect.objectContaining({
      rel: "",
      kind: "quota",
      message:
        "Your storage on the server is full. Uploads wait until there is space.",
    }),
  ]);
  const synced = r.store.baseEntries(r.ctx.pair.id).map((entry) => entry.rel);
  expect(synced.sort()).toEqual(["down.txt", "small.txt"]);
  expect(await readFile(path.join(r.directory, "down.txt"))).toEqual(bytes);
});

it.each([
  new ApiError(429, "Too many", "RESUMABLE_USER_SESSION_LIMIT_EXCEEDED"),
  new ApiError(503, "Recovering", "STORAGE_MUTATION_RECOVERING"),
  new ApiError(503, "Still recovering", "RESUMABLE_COMMIT_RETRYABLE"),
  new ApiError(503, "Busy", "UPLOAD_ADMISSION_BUSY"),
])("waits without an issue while the server is busy: $code", async (error) => {
  const r = await rig(["a.txt"]);
  r.failures.set("a.txt", [error]);
  const first = await syncPair(r.ctx);
  expect(first).toMatchObject({ retrySoon: true, issues: [] });
  expect(r.activity.at(-1)).toMatchObject({
    rel: "a.txt",
    state: "waiting",
    reason: "The server is busy. Trying again soon.",
  });
  expect(r.ctx.resolved).not.toHaveBeenCalled();
  expect((await syncPair(r.ctx)).issues).toEqual([]);
  expect(r.ctx.resolved).toHaveBeenCalledWith("a.txt");
});

it("leaves no server-full issue when a refused group fits file by file", async () => {
  const r = await rig(["a.txt", "b.txt"]);
  const fake = r.start.getMockImplementation()!;
  // Space frees up between the group and the files alone.
  r.start.mockImplementation(async (folderId, files) => {
    if (files.length > 1) throw quota();
    return fake(folderId, files);
  });
  const result = await syncPair(r.ctx);
  expect(result.issues).toEqual([]);
  expect(r.store.baseEntries(r.ctx.pair.id)).toHaveLength(2);
});

it("shows a refusal that needs the owner as a file issue", async () => {
  const r = await rig(["a.txt"]);
  const message = "Storage recovery is required.";
  r.failures.set("a.txt", [
    new ApiError(503, message, "STORAGE_RECOVERY_REQUIRED"),
  ]);
  expect((await syncPair(r.ctx)).issues).toEqual([
    expect.objectContaining({ rel: "a.txt", kind: "error", message }),
  ]);
});

it("stops an unchanged failed plan and retries it in the next pass", async () => {
  const r = await rig(["a.txt"]);
  r.failures.set("a.txt", [new ApiError(500, "Server error")]);
  const first = await syncPair(r.ctx);
  expect(first.retrySoon).toBe(true);
  expect(first.issues).toEqual([
    expect.objectContaining({
      rel: "a.txt",
      source: "operation",
      kind: "error",
    }),
  ]);
  expect(r.start).toHaveBeenCalledTimes(1);
  expect(r.ctx.resolved).not.toHaveBeenCalled();
  expect((await syncPair(r.ctx)).issues).toEqual([]);
  expect(r.start).toHaveBeenCalledTimes(2);
  expect(r.ctx.resolved).toHaveBeenCalledWith("a.txt");
});

it("shows the server's upload limit in the file issue and clears it after retry", async () => {
  const r = await rig(["a.txt"]);
  const message = "This file exceeds the server's 10.0 GB upload limit.";
  r.failures.set("a.txt", [
    new ApiError(413, message, "UPLOAD_SIZE_LIMIT_EXCEEDED"),
  ]);
  const first = await syncPair(r.ctx);
  expect(first.issues).toEqual([
    expect.objectContaining({ rel: "a.txt", kind: "error", message }),
  ]);
  expect(r.ctx.resolved).not.toHaveBeenCalled();
  expect((await syncPair(r.ctx)).issues).toEqual([]);
  expect(r.ctx.resolved).toHaveBeenCalledWith("a.txt");
});

it("sends a refused group's files alone, and keeps another file's latest failure", async () => {
  const r = await rig(["a.txt", "b.txt", "c.txt"]);
  const fake = r.start.getMockImplementation()!;
  r.start.mockImplementation(async (folderId, files) => {
    if (files.length > 1) {
      throw new ApiError(400, "Path too long", "STORAGE_PATH_TOO_LONG");
    }
    return fake(folderId, files);
  });
  r.failures.set("b.txt", [
    new ApiError(500, "Server error"),
    new ApiError(500, "Still broken"),
    new ApiError(500, "Still broken"),
  ]);
  const result = await syncPair(r.ctx);
  expect(r.start.mock.calls.map(([, files]) => files.length)).toEqual([
    3, 1, 1, 1, 1,
  ]);
  expect(result.issues).toEqual([
    expect.objectContaining({
      rel: "b.txt",
      source: "operation",
      kind: "error",
      message: "Still broken",
    }),
  ]);
  expect(r.ctx.resolved).toHaveBeenCalledWith("a.txt");
  expect(r.ctx.resolved).not.toHaveBeenCalledWith("b.txt");
});

it("does not resolve an upload that is still being written", async () => {
  const r = await rig(["a.txt"]);
  await utimes(path.join(r.directory, "a.txt"), new Date(), new Date());
  expect((await syncPair(r.ctx)).retrySoon).toBe(true);
  expect(r.start).not.toHaveBeenCalled();
  expect(r.ctx.resolved).not.toHaveBeenCalled();
});

it("uploads a file dated in the future", async () => {
  const r = await rig(["a.txt"]);
  const ahead = new Date("2099-01-01");
  await utimes(path.join(r.directory, "a.txt"), ahead, ahead);
  await syncPair(r.ctx);
  expect(r.start).toHaveBeenCalled();
});

// Root and Windows can read a file whose mode bits forbid it.
it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
  "keeps an unreadable file's issue without resolving it",
  async () => {
    const r = await rig(["a.txt"]);
    await chmod(path.join(r.directory, "a.txt"), 0o000);
    expect((await syncPair(r.ctx)).issues).toEqual([
      expect.objectContaining({ rel: "a.txt", kind: "error" }),
    ]);
    expect(r.start).not.toHaveBeenCalled();
    expect(r.ctx.resolved).not.toHaveBeenCalled();
  },
);

it("does not resolve an upload when saving sync history fails", async () => {
  const r = await rig(["a.txt"]);
  vi.spyOn(r.store, "putBase").mockImplementation(() => {
    throw new Error("Database write failed");
  });
  await expect(syncPair(r.ctx)).rejects.toThrow("Database write failed");
  expect(r.ctx.resolved).not.toHaveBeenCalled();
  expect(r.activity.at(-1)?.state).toBe("failed");
});

it("clears a download error only after writing and saving the checked copy", async () => {
  const r = await rig([]);
  const bytes = Buffer.from("fake download");
  for (const name of ["a.txt", "b.txt"]) serverFile(r, name, bytes);
  const download = vi
    .spyOn(r.ctx.api, "download")
    .mockImplementation(async () => new Blob([bytes]).stream());
  download.mockImplementationOnce(async () => {
    throw new ApiError(507, "Disk full");
  });
  const result = await syncPair(r.ctx);
  expect(result.issues).toEqual([]);
  expect(r.ctx.resolved).toHaveBeenCalledWith("a.txt");
  expect(await readFile(path.join(r.directory, "a.txt"))).toEqual(bytes);
});

it("does not resolve an aborted transfer", async () => {
  const r = await rig(["a.txt"]);
  r.start.mockRejectedValue(new DOMException("Stopped", "AbortError"));
  await expect(syncPair(r.ctx)).rejects.toMatchObject({ name: "AbortError" });
  expect(r.ctx.resolved).not.toHaveBeenCalled();
});

it("keeps downloads paused when the local free-space limit is reached", async () => {
  const r = await rig([]);
  r.tree.set({
    id: "a",
    type: "file",
    parentId: "root",
    name: "a.txt",
    size: 3,
    checksum: "unused",
    rev: 1,
    modifiedAt: null,
  });
  const result = await syncPair({
    ...r.ctx,
    minFreeBytes: Number.MAX_SAFE_INTEGER,
  });
  expect(result.issues).toEqual([
    expect.objectContaining({ rel: "a.txt", kind: "disk-full" }),
  ]);
  expect(result.retrySoon).toBe(true);
  expect(r.ctx.resolved).not.toHaveBeenCalled();
});

it("preserves a local edit made while a download was running", async () => {
  const r = await rig([]);
  const bytes = Buffer.from("remote copy");
  serverFile(r, "a.txt", bytes);
  vi.spyOn(r.ctx.api, "download").mockImplementation(async () => {
    await writeFile(path.join(r.directory, "a.txt"), "local edit");
    return new Blob([bytes]).stream();
  });
  let running = true;
  await syncPair({
    ...r.ctx,
    current: () => running,
    activity: (update) => {
      if (update.state !== "active") running = false;
      r.activity.push({ ...update });
    },
  });
  expect(r.ctx.resolved).not.toHaveBeenCalled();
  expect(r.activity.at(-1)).toMatchObject({
    state: "waiting",
    reason: "Changed on this computer. Checking again.",
  });
  expect(await readFile(path.join(r.directory, "a.txt"), "utf8")).toBe(
    "local edit",
  );
});

it("stops promptly when paused with a large queue", async () => {
  const r = await rig([]);
  const count = 100_000;
  vi.spyOn(local, "scanLocal").mockResolvedValue({
    entries: Array.from({ length: count }, (_, i) => ({
      rel: `node_modules/f${i}.js`,
      type: "file" as const,
      size: 1,
      mtimeMs: Date.now() - 60_000,
      ino: String(i + 1),
      born: null,
    })),
    excluded: [],
  });
  // Paused as soon as the queue is planned.
  let paused = false;
  const started = performance.now();
  await syncPair({
    ...r.ctx,
    current: () => !paused,
    waiting: (each) => {
      r.waiting.push(each);
      paused = true;
    },
  });
  // Was minutes for a few hundred thousand files, with the engine frozen.
  expect(performance.now() - started).toBeLessThan(10_000);
  expect(r.waiting[0]?.files).toBe(count);
  expect(r.waiting.at(-1)?.files).toBe(0);
  expect(r.start).not.toHaveBeenCalled();
});

it("says the server is checking only once the app has read the whole file", async () => {
  const r = await rig([]);
  const size = SMALL_UPLOAD_BYTES + 1;
  await writeOld(path.join(r.directory, "big.bin"), Buffer.alloc(size));
  // A resumed session the server already has in full: progress is 100% at
  // once, but the app still reads the file for its checksum.
  vi.spyOn(r.ctx.api, "startUpload").mockResolvedValue({
    id: "session",
    chunkSizeBytes: size,
    completedChunks: [{ startByte: 0 }],
    receivedBytes: size,
  } as never);
  let atCheck: Activity | undefined;
  vi.spyOn(r.ctx.api, "completeUpload").mockImplementation(async () => {
    atCheck = r.activity.at(-1);
    return {
      id: "remote-big",
      folderId: "root",
      name: "big.bin",
      sizeBytes: size,
      storageRevision: 1,
      clientModifiedAt: longAgo().toISOString(),
    } as never;
  });

  await syncPair(r.ctx);

  const full = r.activity.filter((each) => each.doneBytes === size);
  expect(full[0]?.checking).toBeUndefined();
  expect(atCheck).toMatchObject({ rel: "big.bin", checking: true });
});

it("shows an upload stopped by a pause as waiting, not failed", async () => {
  const r = await rig(["a.txt"]);
  const pause = new AbortController();
  r.start.mockImplementation(async () => {
    pause.abort();
    throw new DOMException("The operation was aborted.", "AbortError");
  });

  await syncPair({ ...r.ctx, signal: pause.signal }).catch(() => {});

  expect(r.activity.at(-1)).toMatchObject({
    rel: "a.txt",
    state: "waiting",
    reason: "Paused.",
  });
  expect(r.ctx.log).not.toHaveBeenCalled();
});

it.each([
  {
    error: new ApiError(400, "This name is too long.", "NAME_TOO_LONG"),
    reason: "This name is too long.",
  },
  {
    error: new TypeError("fetch failed"),
    reason: "Lost the connection to the server.",
  },
  { error: new Error("Something broke."), reason: "Something broke." },
])("says why an upload failed: $reason", async ({ error, reason }) => {
  const r = await rig(["a.txt"]);
  r.start.mockRejectedValue(error);

  await syncPair(r.ctx).catch(() => {});

  expect(r.activity.at(-1)).toMatchObject({
    rel: "a.txt",
    state: "failed",
    reason,
  });
});

it("keeps a backed-up file that went into Locked, and backs up a new one at its path", async () => {
  const r = await rig(["a.txt", "b.txt"]);
  const ctx = { ...r.ctx, pair: { ...r.ctx.pair, mode: "upload" as const } };
  await syncPair(ctx);
  expect(sentNames(r)).toHaveLength(2);

  // The change feed says a.txt was deleted because it went into Locked.
  r.store.markLockedAway(r.tree.subtree("remote-a.txt"));
  r.tree.removeSubtree("remote-a.txt");
  expect((await syncPair(ctx)).issues).toEqual([]);
  expect(sentNames(r)).toHaveLength(2);
  expect(await readFile(path.join(r.directory, "a.txt"), "utf8")).toBe("a.txt");

  // Written in place, so the inode stays, as when a disk reuses a freed one.
  await writeOld(path.join(r.directory, "a.txt"), "new");
  await syncPair(ctx);
  expect(sentNames(r)).toHaveLength(3);
  expect(r.store.lockedAway(ctx.pair.id)).toEqual([]);
});

it("backs up a new file put inside a kept folder that went into Locked", async () => {
  const r = await rig([]);
  const ctx = { ...r.ctx, pair: { ...r.ctx.pair, mode: "upload" as const } };
  vi.spyOn(r.ctx.api, "createFolder").mockImplementation(
    async (parentId, name) =>
      ({ folder: { id: `remote-${name}`, parentId, name } }) as Awaited<
        ReturnType<typeof r.ctx.api.createFolder>
      >,
  );
  const put = (rel: string, text: string) =>
    writeOld(path.join(r.directory, rel), text);
  await mkdir(path.join(r.directory, "box"));
  await put("box/a.txt", "a");
  await utimes(path.join(r.directory, "box"), longAgo(), longAgo());
  await syncPair(ctx);
  expect(sentNames(r)).toHaveLength(1);

  r.store.markLockedAway(r.tree.subtree("remote-box"));
  r.tree.removeSubtree("remote-box");
  await syncPair(ctx);
  expect(r.ctx.api.createFolder).toHaveBeenCalledTimes(1);
  expect(sentNames(r)).toHaveLength(1);

  await put("box/new.txt", "new");
  await syncPair(ctx);
  expect(r.ctx.api.createFolder).toHaveBeenCalledTimes(2);
  expect(sentNames(r)).toHaveLength(2);
  expect(sentNames(r).at(-1)).toBe("new.txt");
  expect(r.store.lockedAway(ctx.pair.id)).toEqual([
    expect.objectContaining({ rel: "box/a.txt" }),
  ]);
});

it("keeps an opened copy open when the restored drive has the same file", async () => {
  const r = await rig(["a.txt"]);
  const { pair } = r.ctx;
  r.store.setLeftOpen(pair.id, ["a.txt"]);
  serverFile(r, "a.txt", Buffer.from("a.txt"));

  await syncPair({ ...r.ctx, pair: { ...pair, opened: true } });

  expect(sentNames(r)).toEqual([]);
  expect(r.store.leftOpen(pair.id)).toEqual([]);
  expect(r.store.openedFiles().map(({ fileId }) => fileId)).toEqual(["a.txt"]);
});

it("saves the id a folder has now, also when an older version saved less", async () => {
  const r = await rig([]);
  await mkdir(path.join(r.directory, "docs"));
  const folder = {
    id: "docs-id",
    type: "folder" as const,
    parentId: "root",
    name: "docs",
    size: null,
    checksum: null,
    rev: 1,
    modifiedAt: null,
  };
  r.tree.set(folder);
  const now = (await local.statLocal(r.directory, "docs"))!;
  r.store.putBase({
    ...now,
    pairId: r.ctx.pair.id,
    remoteId: folder.id,
    rev: 1,
    checksum: null,
    ino: "1",
    born: null,
  });
  await syncPair(r.ctx);
  expect(r.store.baseEntries(r.ctx.pair.id)).toEqual([
    expect.objectContaining({ rel: "docs", ino: now.ino, born: now.born }),
  ]);
});

it("syncs a file again once it is back from Locked after a restore", async () => {
  const r = await rig(["a.txt"]);
  await syncPair(r.ctx);
  const item = r.tree.items.get("remote-a.txt")!;
  r.store.markLockedAway(["remote-a.txt"]);
  r.store.deleteBase(r.ctx.pair.id, "a.txt");
  r.tree.removeSubtree("remote-a.txt");
  await syncPair(r.ctx);
  expect(sentNames(r)).toHaveLength(1);

  r.tree.set(item);
  await syncPair(r.ctx);
  expect(sentNames(r)).toHaveLength(1);
  expect(r.store.baseEntries(r.ctx.pair.id)).toHaveLength(1);
});
