import { createHash, randomBytes, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vite-plus/test";

import type {
  EngineConfig,
  EngineEvent,
  SyncMode,
  SyncPair,
} from "../shared/types";
import { OPEN_FILES_PAIR } from "../shared/types";
import { SyncEngine } from "./engine";
import { lanes } from "./transfer";

/**
 * The engine against a real Staaash server: the system test stack sets
 * STAAASH_SYNC_TEST_ORIGIN and signs in with its bootstrap owner.
 */
const origin = process.env.STAAASH_SYNC_TEST_ORIGIN;
const EMAIL = process.env.STAAASH_SYNC_TEST_EMAIL ?? "owner-e2e@staaash.test";
const PASSWORD = process.env.STAAASH_SYNC_TEST_PASSWORD ?? "staaash-owner-pass";

let cookie = "";
let token = "";

const web = async (pathname: string, init: RequestInit = {}) => {
  const headers = new Headers(init.headers);
  headers.set("cookie", cookie);
  headers.set("origin", origin ?? "");
  const response = await fetch(new URL(pathname, origin), { ...init, headers });
  if (!response.ok) {
    throw new Error(`${pathname}: ${response.status} ${await response.text()}`);
  }
  return response;
};

/** The browser half of device sign-in, then the app's token exchange. */
const signInDevice = async () => {
  const signIn = await web("/api/auth/sign-in", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email: EMAIL, password: PASSWORD }),
  });
  cookie = signIn.headers
    .getSetCookie()
    .map((each) => each.split(";")[0])
    .join("; ");
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const redirectUri = "http://127.0.0.1:9/callback";
  const approved = (await (
    await web("/api/auth/device/approve", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        redirectUri,
        codeChallenge: challenge,
        deviceName: "Sync test",
      }),
    })
  ).json()) as { redirectUrl: string };
  const code = new URL(approved.redirectUrl).searchParams.get("code");
  const exchanged = (await (
    await web("/api/auth/device/token", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code, codeVerifier: verifier, redirectUri }),
    })
  ).json()) as { token: string };
  return exchanged.token;
};

/** Another client: the web app, signed in with the browser cookie. */
const server = {
  createFolder: async (name: string, parentId: string | null = null) =>
    (
      (await (
        await web("/api/files/folders", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ parentId, name }),
        })
      ).json()) as { folder: { id: string } }
    ).folder.id,
  upload: async (folderId: string, name: string, text: string) => {
    const form = new FormData();
    form.set("folderId", folderId);
    form.set(
      "manifest",
      JSON.stringify([
        { clientKey: "0", originalName: name, conflictStrategy: "replace" },
      ]),
    );
    form.append("files", new Blob([text]), name);
    await web("/api/files/files", { method: "POST", body: form });
  },
  list: async (folderId: string) => {
    const page = (await (
      await web(`/api/sync/snapshot?folderId=${folderId}&limit=5000`)
    ).json()) as {
      items: {
        id: string;
        type: string;
        path: string;
        name: string;
        parentId: string;
        contentChecksum: string | null;
      }[];
    };
    return page.items;
  },
  read: async (fileId: string) =>
    (await web(`/api/files/files/${fileId}/download`)).text(),
  post: (pathname: string, body: unknown = {}) =>
    web(pathname, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
};

const sha = (text: string) => createHash("sha256").update(text).digest("hex");

/** Written a while ago, so the engine treats the file as finished. */
const writeOld = async (file: string, text: string) => {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, text);
  const past = new Date(Date.now() - 60_000);
  await utimes(file, past, past);
};

const rigs: { engine: SyncEngine; root: string }[] = [];
/** Server folders the tests made; removed for good at the end. */
const made = new Set<string>();

const rig = async (
  mode: SyncMode = "two-way",
  existingFolderId?: string,
  extra: Partial<EngineConfig> = {},
) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "staaash-sync-"));
  const local = path.join(root, "local");
  const trash = path.join(root, "trash");
  const data = path.join(root, "data");
  await mkdir(local);
  await mkdir(trash);
  await mkdir(data);
  const folderId =
    existingFolderId ?? (await server.createFolder(`sync-${randomUUID()}`));
  made.add(folderId);
  const notes: string[] = [];
  const events: EngineEvent[] = [];
  let config: EngineConfig = {
    serverUrl: origin ?? "",
    token,
    deviceName: "Test PC",
    pairs: [
      {
        id: "pair",
        localPath: local,
        remoteFolderId: folderId,
        remoteLabel: "test",
        mode,
      },
    ],
    ignore: [],
    minFreeBytes: 0,
    uploadLimitKBps: null,
    downloadLimitKBps: null,
    filesAtOnce: 4,
    paused: false,
    ...extra,
  };
  const start = async () => {
    const engine = new SyncEngine(
      {
        emit: (event) => {
          events.push(event);
          if (event.type === "notify") notes.push(event.title);
        },
        trash: async (file) => {
          await result.beforeTrash(file);
          await rename(
            file,
            path.join(trash, `${randomUUID()}-${path.basename(file)}`),
          );
        },
        watch: async () => () => {},
        log: () => {},
      },
      data,
    );
    await engine.configure(config);
    return engine;
  };
  const result = {
    root,
    local,
    trash,
    folderId,
    engine: await start(),
    notes,
    events,
    at: (rel: string) => path.join(local, ...rel.split("/")),
    /** Runs just before the app's trash takes a file. */
    beforeTrash: async (_file: string) => {},
    /** Runs passes until one finds nothing to do. */
    sync: async () => {
      await result.engine.syncNow();
      await result.engine.syncNow();
    },
    configure: async (patch: Partial<EngineConfig>) => {
      config = { ...config, ...patch };
      await result.engine.configure(config);
    },
    /**
     * Stops the engine as the app does on quit, runs `whileStopped`, and
     * starts a new one on the same data.
     */
    restart: async (whileStopped: () => Promise<void> = async () => {}) => {
      await result.engine.stop();
      await whileStopped();
      result.engine = await start();
    },
    /**
     * Runs `change`, syncs, then puts the sync history back to what it was
     * before: the files and the server moved on, but the app stopped before
     * it saved that. Then a new engine syncs again.
     */
    interrupted: async (change: () => Promise<void>) => {
      await result.engine.stop();
      const saved = history(data);
      result.engine = await start();
      await change();
      await result.sync();
      await result.engine.stop();
      restoreHistory(data, saved);
      result.engine = await start();
      await result.sync();
    },
    remote: async () =>
      new Map(
        (await server.list(folderId)).map((item) => [
          item.path.split("/").slice(1).join("/"),
          item,
        ]),
      ),
  };
  rigs.push(result);
  return result;
};

const HISTORY_TABLES = ["base", "upload", "conflict"];

/** Transfers finished so far. */
const finished = (engine: SyncEngine) =>
  engine.status().activity.filter((each) => each.state === "done").length;

/** Waits until a transfer is running and has moved some bytes. */
const transferStarted = async (engine: SyncEngine) => {
  for (let tries = 0; tries < 200; tries += 1) {
    const moving = engine
      .status()
      .activity.some((each) => each.state === "active" && each.doneBytes > 0);
    if (moving) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("No transfer started.");
};

/** Upload sessions the engine has open on the server. */
const pendingSessions = (root: string) => {
  const db = new DatabaseSync(path.join(root, "data", "sync.db"));
  const rows = db.prepare("SELECT sessionId FROM upload").all() as {
    sessionId: string;
  }[];
  db.close();
  return rows.map((row) => row.sessionId);
};

/** The engine's saved sync history: what both sides last agreed on. */
const history = (data: string) => {
  const db = new DatabaseSync(path.join(data, "sync.db"));
  const rows = Object.fromEntries(
    HISTORY_TABLES.map((table) => [
      table,
      db.prepare(`SELECT * FROM ${table}`).all(),
    ]),
  );
  db.close();
  return rows;
};

const restoreHistory = (data: string, rows: ReturnType<typeof history>) => {
  const db = new DatabaseSync(path.join(data, "sync.db"));
  for (const table of HISTORY_TABLES) {
    db.exec(`DELETE FROM ${table}`);
    for (const row of rows[table] ?? []) {
      const columns = Object.keys(row);
      db.prepare(
        `INSERT INTO ${table} (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`,
      ).run(...(Object.values(row) as SQLInputValue[]));
    }
  }
  db.close();
};

/** Everything under a folder, by relative path, with file contents. */
const tree = async (dir: string, rel = ""): Promise<Record<string, string>> => {
  const out: Record<string, string> = {};
  for (const entry of await readdir(path.join(dir, rel), {
    withFileTypes: true,
  })) {
    const child = rel ? `${rel}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      out[`${child}/`] = "";
      Object.assign(out, await tree(dir, child));
    } else {
      out[child] = await readFile(path.join(dir, child), "utf8");
    }
  }
  return out;
};

describe.skipIf(!origin)("sync against a real server", () => {
  beforeAll(async () => {
    token = await signInDevice();
  });

  // The stack runs other suites after this one, and its backup check
  // copies every stored byte; leave nothing behind.
  afterAll(async () => {
    for (const id of made) {
      await server.post(`/api/files/folders/${id}/trash`).catch(() => {});
    }
    await server.post("/api/files/trash/clear");
  }, 120_000);

  afterEach(async () => {
    for (const each of rigs.splice(0)) {
      await each.engine.stop();
      await rm(each.root, { recursive: true, force: true });
    }
  });

  describe("files opened from the web drive", () => {
    const setUp = async (extraPairs: SyncPair[] = []) => {
      const r = await rig();
      const pair: SyncPair = {
        id: OPEN_FILES_PAIR,
        localPath: r.local,
        remoteFolderId: r.folderId,
        remoteLabel: "Open files",
        mode: "two-way",
        opened: true,
      };
      await r.configure({
        pairs: [pair, ...extraPairs],
      });
      const a = await server.createFolder("A", r.folderId);
      const b = await server.createFolder("B", a);
      await server.upload(b, "report.txt", "v1");
      await server.upload(a, "other.txt", "not opened");
      await server.upload(r.folderId, "top.txt", "not opened");
      const remote = await r.remote();
      return {
        r,
        pair,
        a,
        b,
        report: remote.get("A/B/report.txt")!.id,
        other: remote.get("A/other.txt")!.id,
      };
    };

    it("brings down only the opened file, in its drive folders", async () => {
      const { r, report } = await setUp();
      await r.sync();
      expect(await tree(r.local)).toEqual({});
      expect(await r.engine.open(report)).toEqual({
        path: r.at("A/B/report.txt"),
      });
      expect(await tree(r.local)).toEqual({
        "A/": "",
        "A/B/": "",
        "A/B/report.txt": "v1",
      });
    });

    it("sends saves to the same file and brings server edits down", async () => {
      const { r, b, report } = await setUp();
      await r.engine.open(report);
      await writeOld(r.at("A/B/report.txt"), "v2 from word");
      await r.sync();
      const after = (await r.remote()).get("A/B/report.txt");
      expect(after?.id).toBe(report);
      expect(after?.contentChecksum).toBe(sha("v2 from word"));
      await server.upload(b, "report.txt", "v3 from browser");
      await r.sync();
      expect(await tree(r.local)).toEqual({
        "A/": "",
        "A/B/": "",
        "A/B/report.txt": "v3 from browser",
      });
    });

    it("keeps both versions when the file changed in both places", async () => {
      const { r, b, report } = await setUp();
      await r.engine.open(report);
      await server.upload(b, "report.txt", "browser");
      await writeOld(r.at("A/B/report.txt"), "desktop");
      await r.sync();
      await r.sync();
      const local = await tree(r.local);
      expect(local["A/B/report.txt"]).toBe("browser");
      const copy = Object.keys(local).find((rel) => rel.includes("conflict"));
      expect(copy && local[copy]).toBe("desktop");
      const remote = await r.remote();
      expect(remote.get(copy!)?.contentChecksum).toBe(sha("desktop"));
      // The copy stays open like the file it came from, and closes with it.
      expect(await r.engine.closeOpened(0)).toBe(3);
      expect(await r.engine.closeOpened(Date.now() + 1000)).toBe(0);
      expect(await tree(r.local)).toEqual({});
    });

    it("follows a rename on the server", async () => {
      const { r, report } = await setUp();
      await r.engine.open(report);
      await server.post(`/api/files/files/${report}/rename`, {
        name: "final.txt",
      });
      await r.sync();
      expect(await tree(r.local)).toEqual({
        "A/": "",
        "A/B/": "",
        "A/B/final.txt": "v1",
      });
    });

    it("closes a copy deleted here and leaves the drive alone", async () => {
      const { r, report } = await setUp();
      await r.engine.open(report);
      await rm(r.at("A/B"), { recursive: true });
      await r.sync();
      const remote = await r.remote();
      expect(remote.get("A/B/report.txt")?.contentChecksum).toBe(sha("v1"));
      expect(await r.engine.closeOpened(0)).toBe(0);
      await r.sync();
      expect(await tree(r.local)).toEqual({ "A/": "" });
    });

    it("keeps a save that goes through a temporary name", async () => {
      const { r, report } = await setUp();
      await r.engine.open(report);
      const dir = r.at("A/B");
      await writeFile(path.join(dir, "~WRL0001.tmp"), "word save");
      await rename(r.at("A/B/report.txt"), path.join(dir, "~WRL0002.tmp"));
      await r.sync();
      await rename(path.join(dir, "~WRL0001.tmp"), r.at("A/B/report.txt"));
      await rm(path.join(dir, "~WRL0002.tmp"));
      const past = new Date(Date.now() - 60_000);
      await utimes(r.at("A/B/report.txt"), past, past);
      await r.sync();
      const saved = (await r.remote()).get("A/B/report.txt");
      expect(saved?.contentChecksum).toBe(sha("word save"));
      expect(await r.engine.closeOpened(0)).toBe(1);
    });

    it("cleans up only copies the drive already has", async () => {
      const { r, report, other } = await setUp();
      await r.engine.open(report);
      await r.engine.open(other);
      await writeOld(r.at("A/other.txt"), "not sent yet");
      expect(await r.engine.closeOpened(Date.now() + 1000)).toBe(1);
      expect(await tree(r.local)).toEqual({
        "A/": "",
        "A/other.txt": "not sent yet",
      });
      await r.sync();
      expect((await r.remote()).get("A/other.txt")?.contentChecksum).toBe(
        sha("not sent yet"),
      );
      expect(await r.engine.closeOpened(Date.now() + 1000)).toBe(0);
      expect(await tree(r.local)).toEqual({});
      expect((await r.remote()).get("A/B/report.txt")?.contentChecksum).toBe(
        sha("v1"),
      );
    });

    it("keeps recent copies when cleaning up old ones", async () => {
      const { r, report } = await setUp();
      await r.engine.open(report);
      expect(await r.engine.closeOpened(Date.now() - 60_000)).toBe(1);
      expect(await readFile(r.at("A/B/report.txt"), "utf8")).toBe("v1");
    });

    it("keeps syncing a copy saved again while cleanup trashed the old one", async () => {
      const { r, report } = await setUp();
      await r.engine.open(report);
      r.beforeTrash = () => writeOld(r.at("A/B/report.txt"), "v2");
      expect(await r.engine.closeOpened(Date.now() + 1000)).toBe(1);
      await r.sync();
      expect((await r.remote()).get("A/B/report.txt")?.contentChecksum).toBe(
        sha("v2"),
      );
    });

    it("syncs a copy put back beside a new save as a conflict copy", async () => {
      const { r, report } = await setUp();
      await r.engine.open(report);
      r.beforeTrash = async () => {
        await writeOld(r.at("A/B/report.txt"), "v2");
        throw new Error("the trash is full");
      };
      await r.engine.closeOpened(Date.now() + 1000);
      const copy = (await readdir(r.at("A/B"))).find((name) =>
        name.includes("conflict"),
      )!;
      // Downloaded moments ago; old, so sync doesn't wait for it to settle.
      const past = new Date(Date.now() - 60_000);
      await utimes(r.at(`A/B/${copy}`), past, past);
      await r.sync();
      expect((await r.remote()).get(`A/B/${copy}`)?.contentChecksum).toBe(
        sha("v1"),
      );
      expect((await r.remote()).get("A/B/report.txt")?.contentChecksum).toBe(
        sha("v2"),
      );
    });

    it("keeps its records while left out, as during a move of its folder", async () => {
      const { r, pair, report } = await setUp();
      await r.engine.open(report);
      await r.configure({ pairs: [] });
      await r.configure({ pairs: [pair] });
      await writeOld(r.at("A/B/report.txt"), "v2");
      await r.sync();
      expect((await r.remote()).get("A/B/report.txt")?.contentChecksum).toBe(
        sha("v2"),
      );
      expect(Object.keys(await tree(r.local))).not.toContainEqual(
        expect.stringContaining("conflict"),
      );
    });

    it("opens a file the server changed while the pair was left out", async () => {
      const { r, pair, b, report } = await setUp();
      await r.engine.open(report);
      await r.configure({ pairs: [] });
      await server.upload(b, "report.txt", "v2");
      await r.sync();
      await r.configure({ pairs: [pair] });
      expect(await r.engine.open(report)).toEqual({
        path: r.at("A/B/report.txt"),
      });
      expect(await readFile(r.at("A/B/report.txt"), "utf8")).toBe("v2");
    });

    it("counts conflict copies waiting to go up while the pair is left out", async () => {
      const { r, pair, b, report } = await setUp();
      await r.engine.open(report);
      await server.upload(b, "report.txt", "browser");
      await writeOld(r.at("A/B/report.txt"), "desktop");
      await r.sync();
      await r.sync();
      await r.configure({ pairs: [] });
      expect(await r.engine.closeOpened(Date.now() + 1000)).toBe(3);
      await r.configure({ pairs: [pair] });
    });

    it("puts a copy back when the trash fails", async () => {
      const { r, report } = await setUp();
      await r.engine.open(report);
      await chmod(r.trash, 0o500);
      try {
        expect(await r.engine.closeOpened(Date.now() + 1000)).toBe(1);
      } finally {
        await chmod(r.trash, 0o700);
      }
      expect(await readdir(r.at("A/B"))).toEqual(["report.txt"]);
      expect(await readFile(r.at("A/B/report.txt"), "utf8")).toBe("v1");
    });

    it("opens the copy in a two-way folder that syncs the file", async () => {
      const synced = await mkdtemp(path.join(os.tmpdir(), "staaash-synced-"));
      const r = await rig();
      const a = await server.createFolder("A", r.folderId);
      await server.upload(a, "report.txt", "v1");
      const report = (await r.remote()).get("A/report.txt")!.id;
      await r.configure({
        pairs: [
          {
            id: "pair",
            localPath: r.local,
            remoteFolderId: r.folderId,
            remoteLabel: "Open files",
            mode: "two-way",
            opened: true,
          },
          {
            id: "synced",
            localPath: synced,
            remoteFolderId: a,
            remoteLabel: "A",
            mode: "two-way",
          },
        ],
      });
      expect(await r.engine.open(report)).toEqual({
        path: path.join(synced, "report.txt"),
      });
      expect(await tree(r.local)).toEqual({});
    });

    it("opens an upload-only copy only while it matches the drive", async () => {
      const backup = await mkdtemp(path.join(os.tmpdir(), "staaash-backup-"));
      const r = await rig();
      const a = await server.createFolder("A", r.folderId);
      const pairs: SyncPair[] = [
        {
          id: "pair",
          localPath: r.local,
          remoteFolderId: r.folderId,
          remoteLabel: "Open files",
          mode: "two-way",
          opened: true,
        },
        {
          id: "backup",
          localPath: backup,
          remoteFolderId: a,
          remoteLabel: "A",
          mode: "upload",
        },
      ];
      await r.configure({ pairs });
      await writeOld(path.join(backup, "report.txt"), "v1");
      await r.sync();
      const report = (await r.remote()).get("A/report.txt")!.id;
      expect(await r.engine.open(report)).toEqual({
        path: path.join(backup, "report.txt"),
      });
      await server.upload(a, "report.txt", "edited in the browser");
      expect(await r.engine.open(report)).toEqual({
        path: r.at("A/report.txt"),
      });
      expect(await readFile(r.at("A/report.txt"), "utf8")).toBe(
        "edited in the browser",
      );
    });
  });

  it("uploads new local files and folders", async () => {
    const r = await rig();
    await writeOld(r.at("a.txt"), "alpha");
    await writeOld(r.at("docs/deep/b.txt"), "beta");
    await writeOld(r.at("empty.txt"), "");
    await r.sync();
    const remote = await r.remote();
    expect(remote.get("a.txt")?.contentChecksum).toBe(sha("alpha"));
    expect(remote.get("docs/deep/b.txt")?.contentChecksum).toBe(sha("beta"));
    expect(remote.has("empty.txt")).toBe(true);
  });

  // Windows can't hold these names, and links there need extra rights.
  it.skipIf(process.platform === "win32")(
    "uploads names Windows refuses where the server's disk keeps them, and lists links apart",
    async (context) => {
      const { windowsNamesOnly } = (await (
        await web("/api/version")
      ).json()) as {
        windowsNamesOnly: boolean;
      };
      if (windowsNamesOnly) context.skip();
      const r = await rig();
      await writeOld(r.at("notes: day 1.txt"), "colon");
      await writeOld(r.at("lib/aux.js"), "aux");
      await symlink(r.at("lib"), r.at("shortcut"));
      await r.sync();
      const remote = await r.remote();
      expect(remote.get("notes: day 1.txt")?.contentChecksum).toBe(
        sha("colon"),
      );
      expect(remote.get("lib/aux.js")?.contentChecksum).toBe(sha("aux"));
      expect(remote.has("shortcut")).toBe(false);
      expect(r.engine.status()).toMatchObject({
        issues: [],
        links: [expect.objectContaining({ rel: "shortcut", kind: "link" })],
      });
    },
  );

  it("downloads server files with their contents", async () => {
    const r = await rig();
    const sub = await server.createFolder("photos", r.folderId);
    await server.upload(sub, "c.txt", "gamma");
    await r.sync();
    expect(await readFile(r.at("photos/c.txt"), "utf8")).toBe("gamma");
    expect(await readdir(r.local)).toEqual(["photos"]);
  });

  it("replaces an edited file in place, keeping its server id", async () => {
    const r = await rig();
    await writeOld(r.at("a.txt"), "one");
    await r.sync();
    const before = (await r.remote()).get("a.txt");
    await writeOld(r.at("a.txt"), "two!");
    await r.sync();
    const after = (await r.remote()).get("a.txt");
    expect(after?.id).toBe(before?.id);
    expect(after?.contentChecksum).toBe(sha("two!"));
  });

  it("follows a server edit", async () => {
    const r = await rig();
    await writeOld(r.at("a.txt"), "one");
    await r.sync();
    await server.upload(r.folderId, "a.txt", "server edit");
    await r.sync();
    expect(await readFile(r.at("a.txt"), "utf8")).toBe("server edit");
  });

  it("repeats a server rename locally without downloading again", async () => {
    const r = await rig();
    await writeOld(r.at("a.txt"), "rename me");
    await r.sync();
    const { ino } = await stat(r.at("a.txt"));
    const file = (await r.remote()).get("a.txt");
    await server.post(`/api/files/files/${file?.id}/rename`, { name: "b.txt" });
    await r.sync();
    expect(existsSync(r.at("a.txt"))).toBe(false);
    expect((await stat(r.at("b.txt"))).ino).toBe(ino);
  });

  it("repeats a local rename and move on the server, keeping the id", async () => {
    const r = await rig();
    await writeOld(r.at("a.txt"), "move me");
    await mkdir(r.at("inbox"));
    await r.sync();
    const before = (await r.remote()).get("a.txt");
    await rename(r.at("a.txt"), r.at("inbox/b.txt"));
    await r.sync();
    const remote = await r.remote();
    expect(remote.has("a.txt")).toBe(false);
    expect(remote.get("inbox/b.txt")?.id).toBe(before?.id);
  });

  it("trashes on the server what was deleted here, and here what the server trashed", async () => {
    const r = await rig();
    await writeOld(r.at("mine.txt"), "1");
    await writeOld(r.at("theirs.txt"), "2");
    await r.sync();
    await rm(r.at("mine.txt"));
    const theirs = (await r.remote()).get("theirs.txt");
    await server.post(`/api/files/files/${theirs?.id}/trash`);
    await r.sync();
    expect((await r.remote()).has("mine.txt")).toBe(false);
    expect(existsSync(r.at("theirs.txt"))).toBe(false);
    expect(
      (await readdir(r.trash)).some((name) => name.endsWith("theirs.txt")),
    ).toBe(true);
  });

  it("keeps both versions after a conflict, and keep-mine settles it", async () => {
    const r = await rig();
    await writeOld(r.at("report.txt"), "base");
    await r.sync();
    const original = (await r.remote()).get("report.txt");
    await server.upload(r.folderId, "report.txt", "theirs");
    await writeOld(r.at("report.txt"), "mine");
    await r.sync();
    const names = await readdir(r.local);
    const copy = names.find((name) =>
      name.startsWith("report (conflict, Test PC,"),
    );
    expect(copy).toBeDefined();
    expect(await readFile(r.at("report.txt"), "utf8")).toBe("theirs");
    expect(await readFile(r.at(copy ?? ""), "utf8")).toBe("mine");
    expect(r.notes).toContain("Sync conflict");

    const [conflict] = r.engine.status().conflicts;
    expect(conflict?.copyRel).toBe(copy);
    await r.engine.resolveConflict(conflict?.id ?? 0, "keep-mine");
    await r.sync();
    expect(await readFile(r.at("report.txt"), "utf8")).toBe("mine");
    expect(existsSync(r.at(copy ?? ""))).toBe(false);
    const after = (await r.remote()).get("report.txt");
    expect(after?.id).toBe(original?.id);
    expect(after?.contentChecksum).toBe(sha("mine"));
    expect(r.engine.status().conflicts).toEqual([]);
  });

  it("download-only keeps a local edit aside and restores the server version", async () => {
    const r = await rig("download");
    await server.upload(r.folderId, "a.txt", "server");
    await r.sync();
    await writeOld(r.at("a.txt"), "local edit");
    await writeOld(r.at("local-only.txt"), "stays here");
    await r.sync();
    expect(await readFile(r.at("a.txt"), "utf8")).toBe("server");
    const names = await readdir(r.local);
    expect(names.some((name) => name.startsWith("a (conflict, Test PC,"))).toBe(
      true,
    );
    expect((await r.remote()).size).toBe(1);
  });

  it("upload-only wins a conflict and keeps the server's version as an older version", async () => {
    const r = await rig("upload");
    await writeOld(r.at("a.txt"), "base");
    await r.sync();
    const original = (await r.remote()).get("a.txt");
    await server.upload(r.folderId, "a.txt", "server edit");
    await writeOld(r.at("a.txt"), "computer wins");
    await r.sync();
    const after = (await r.remote()).get("a.txt");
    expect(after?.id).toBe(original?.id);
    expect(await server.read(after?.id ?? "")).toBe("computer wins");
    expect((await r.remote()).size).toBe(1);
    const versions = (await (
      await fetch(new URL(`/api/files/files/${after?.id}/versions`, origin), {
        headers: { cookie, origin: origin ?? "" },
      })
    ).json()) as { versions: { sizeBytes: number }[] };
    expect(versions.versions.map((version) => version.sizeBytes)).toContain(
      "server edit".length,
    );
  });

  it("sends a big file in chunks and brings it back intact", async () => {
    const r = await rig();
    const big = randomBytes(40 * 1024 * 1024);
    await mkdir(r.at("video"));
    await writeFile(r.at("video/big.bin"), big);
    const past = new Date(Date.now() - 60_000);
    await utimes(r.at("video/big.bin"), past, past);
    await r.sync();
    const hash = createHash("sha256").update(big).digest("hex");
    expect((await r.remote()).get("video/big.bin")?.contentChecksum).toBe(hash);

    const other = await rig("download", r.folderId);
    await other.sync();
    const copy = await readFile(other.at("video/big.bin"));
    expect(createHash("sha256").update(copy).digest("hex")).toBe(hash);
    expect((await stat(other.at("video/big.bin"))).mtimeMs).toBe(
      past.getTime(),
    );
  });

  it("waits while the account is full, then uploads once there is space", async () => {
    // Paused until the limit is set, so no pass uploads the files first.
    const r = await rig("two-way", undefined, { paused: true });
    // Refused together, then one by one, until the account has space.
    const names = Array.from(
      { length: lanes(4).smallUploads + 4 },
      (_, index) => `f${index}.txt`,
    ).sort();
    for (const name of names) await writeOld(r.at(name), name);
    const owner = (
      (await (await web("/api/auth/session")).json()) as {
        user: { id: string };
      }
    ).user.id;
    const limit = (limitBytes: string | null) =>
      web(`/api/admin/users/${owner}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ storageLimitBytes: limitBytes }),
      });
    await limit("1");
    try {
      await r.configure({ paused: false });
      await r.engine.syncNow();
      const status = r.engine.status();
      const tried = status.activity.filter((each) => each.direction === "up");
      expect(tried.length).toBeGreaterThan(0);
      expect(tried.every((each) => each.state === "waiting")).toBe(true);
      expect(status.issues).toEqual([
        expect.objectContaining({ rel: "", kind: "quota" }),
      ]);
      expect(r.notes).toEqual(["Sync needs you"]);
    } finally {
      await limit(null);
    }
    await r.sync();
    expect([...(await r.remote()).keys()].sort()).toEqual(names);
    expect(r.engine.status().issues).toEqual([]);
  });

  it("moves a whole folder locally when the server renames it", async () => {
    const r = await rig();
    await writeOld(r.at("old/one.txt"), "1");
    await writeOld(r.at("old/two.txt"), "2");
    await r.sync();
    const { ino } = await stat(r.at("old"));
    const folder = (await r.remote()).get("old");
    await server.post(`/api/files/folders/${folder?.id}/rename`, {
      name: "new",
    });
    await r.sync();
    expect((await stat(r.at("new"))).ino).toBe(ino);
    expect(existsSync(r.at("old"))).toBe(false);
    expect(await readFile(r.at("new/two.txt"), "utf8")).toBe("2");
    expect((await readdir(r.trash)).length).toBe(0);
  });

  it(
    "renames a folder too big for one request through the server's background change",
    { timeout: 240_000 },
    async () => {
      const r = await rig();
      // Over the 2,000 items the server changes in the background.
      for (let index = 0; index < 2_001; index += 1) {
        await writeOld(r.at(`big/f${index}.txt`), String(index));
      }
      await r.sync();
      const before = await r.remote();
      expect(before.size).toBe(2_002);
      await rename(r.at("big"), r.at("renamed"));
      const calls = vi.spyOn(globalThis, "fetch");
      try {
        await r.sync();
        // Followed as an operation, not held open in the rename request.
        expect(
          calls.mock.calls.some(([url]) =>
            (url instanceof Request ? url.url : url.toString()).includes(
              "/api/files/folders/operations/",
            ),
          ),
        ).toBe(true);
      } finally {
        calls.mockRestore();
      }
      const remote = await r.remote();
      // One folder rename on the server, not 2,001 file moves.
      expect(remote.get("renamed")?.id).toBe(before.get("big")?.id);
      expect(remote.has("big")).toBe(false);
      expect(remote.get("renamed/f2000.txt")?.contentChecksum).toBe(
        sha("2000"),
      );
      expect(r.engine.status().issues).toEqual([]);
    },
  );

  it("upload-only keeps the server copy of a file deleted here", async () => {
    const r = await rig("upload");
    await writeOld(r.at("keep.txt"), "backup");
    await r.sync();
    await rm(r.at("keep.txt"));
    await r.sync();
    expect((await r.remote()).get("keep.txt")?.contentChecksum).toBe(
      sha("backup"),
    );
    expect(existsSync(r.at("keep.txt"))).toBe(false);
    expect(r.engine.status().folderSizes.pair).toMatchObject({
      server: { bytes: 6 },
      computer: { bytes: 0 },
    });
  });

  it("stops when every file of a big folder disappears locally", async () => {
    const r = await rig();
    for (let index = 0; index < 10; index += 1) {
      await writeOld(r.at(`f${index}.txt`), String(index));
    }
    await r.sync();
    for (const name of await readdir(r.local)) await rm(r.at(name));
    await r.sync();
    expect((await r.remote()).size).toBe(10);
    expect(r.engine.status().issues.map((issue) => issue.kind)).toEqual([
      "folder-emptied",
    ]);
    await r.engine.resolvePair("pair", "download-again");
    await r.sync();
    expect((await readdir(r.local)).length).toBe(10);
  });
  it("keeps the id, share links and favorites when a file is emptied", async () => {
    const r = await rig();
    await writeOld(r.at("notes.txt"), "something");
    await r.sync();
    const before = (await r.remote()).get("notes.txt");
    await writeOld(r.at("notes.txt"), "");
    await r.sync();
    const after = (await r.remote()).get("notes.txt");
    expect(after?.id).toBe(before?.id);
    expect(after?.contentChecksum).toBe(sha(""));
  });

  it("links an identical local copy of a server file with no checksum", async () => {
    // Only the seeded file has none; the upload routes always record one.
    const folders = (await (await web("/api/files/folders/tree")).json()) as {
      folders: { id: string; isFilesRoot: boolean }[];
    };
    const drive = folders.folders.find((each) => each.isFilesRoot)?.id ?? "";
    const top = await server.list(drive);
    const seeded = top.find(
      (each) => each.name === "shared-preview.png" && !each.contentChecksum,
    );
    expect(seeded).toBeDefined();
    const everythingElse = top
      .filter(
        (each) => each.parentId === drive && each.name !== "shared-preview.png",
      )
      .map((each) => each.name);
    const r = await rig("two-way", drive, {
      paused: true,
      ignore: everythingElse,
    });
    made.delete(drive);
    const bytes = Buffer.from(
      await (
        await web(`/api/files/files/${seeded?.id}/download`)
      ).arrayBuffer(),
    );
    await mkdir(r.local, { recursive: true });
    await writeFile(r.at("shared-preview.png"), bytes);
    await r.configure({ paused: false });
    await r.sync();
    expect(await readdir(r.local)).toEqual(["shared-preview.png"]);
    expect(await readdir(r.trash)).toEqual([]);
    const done = finished(r.engine);
    await r.sync();
    expect(finished(r.engine)).toBe(done);
  });

  describe("skipped folders", () => {
    const skipping = (r: Awaited<ReturnType<typeof rig>>, id: string) => ({
      id: "pair",
      localPath: r.local,
      remoteFolderId: r.folderId,
      remoteLabel: "test",
      mode: "two-way" as const,
      skipFolders: [{ id, label: "lexend" }],
    });

    it("syncs the rest of a folder and leaves a skipped folder alone", async () => {
      // Paused, so no pass sees the new folder before the skip is set.
      const r = await rig("two-way", undefined, { paused: true });
      const left = await server.createFolder("lexend", r.folderId);
      await server.upload(left, "server.txt", "server");
      await server.upload(r.folderId, "top.txt", "top");
      await r.configure({ pairs: [skipping(r, left)], paused: false });
      await writeOld(r.at("mine.txt"), "mine");
      await writeOld(r.at("lexend/local.txt"), "local");
      await r.sync();
      expect(await tree(r.local)).toEqual({
        "lexend/": "",
        "lexend/local.txt": "local",
        "mine.txt": "mine",
        "top.txt": "top",
      });
      const remote = await r.remote();
      expect(remote.get("mine.txt")?.contentChecksum).toBe(sha("mine"));
      expect(remote.get("lexend/server.txt")?.contentChecksum).toBe(
        sha("server"),
      );
      expect(remote.has("lexend/local.txt")).toBe(false);
      expect(r.engine.status().folderSizes.pair).toMatchObject({
        server: { bytes: 7 },
        computer: { bytes: 7 },
      });
    });

    it("syncs a skipped folder through its own pair, elsewhere", async () => {
      // Paused, so no pass sees the new folder before the skip is set.
      const r = await rig("two-way", undefined, { paused: true });
      const left = await server.createFolder("lexend", r.folderId);
      const elsewhere = path.join(r.root, "elsewhere");
      await mkdir(elsewhere);
      await writeOld(path.join(elsewhere, "font.txt"), "font");
      await server.upload(r.folderId, "top.txt", "top");
      await r.configure({
        paused: false,
        pairs: [
          skipping(r, left),
          {
            id: "own",
            localPath: elsewhere,
            remoteFolderId: left,
            remoteLabel: "lexend",
            mode: "upload",
          },
        ],
      });
      await r.sync();
      expect(await tree(r.local)).toEqual({ "top.txt": "top" });
      expect((await r.remote()).get("lexend/font.txt")?.contentChecksum).toBe(
        sha("font"),
      );
      expect(await readdir(r.trash)).toEqual([]);
    });

    it("trashes nothing when a synced folder becomes skipped, and combines when it comes back", async () => {
      const r = await rig();
      await writeOld(r.at("docs/a.txt"), "a");
      await r.sync();
      const docs = (await r.remote()).get("docs");
      await r.configure({ pairs: [skipping(r, docs?.id ?? "")] });
      await writeOld(r.at("docs/b.txt"), "b");
      await r.sync();
      expect(await readdir(r.trash)).toEqual([]);
      expect((await r.remote()).has("docs/b.txt")).toBe(false);
      await r.configure({
        pairs: [{ ...skipping(r, ""), skipFolders: [] }],
      });
      await r.sync();
      expect((await r.remote()).get("docs/a.txt")?.contentChecksum).toBe(
        sha("a"),
      );
      expect((await r.remote()).get("docs/b.txt")?.contentChecksum).toBe(
        sha("b"),
      );
    });
  });

  describe("skipped computer folders", () => {
    const skipping = (
      r: Awaited<ReturnType<typeof rig>>,
      skipPaths: string[],
    ) => ({
      id: "pair",
      localPath: r.local,
      remoteFolderId: r.folderId,
      remoteLabel: "test",
      mode: "two-way" as const,
      skipPaths,
    });

    it("leaves a skipped path alone on both sides and syncs the rest", async () => {
      const r = await rig("two-way", undefined, { paused: true });
      const raw = await server.createFolder("raw", r.folderId);
      await server.upload(raw, "server.txt", "server");
      await server.upload(r.folderId, "top.txt", "top");
      await writeOld(r.at("mine.txt"), "mine");
      await writeOld(r.at("raw/local.txt"), "local");
      await writeOld(r.at("raw/deep/more.txt"), "more");
      await r.configure({ pairs: [skipping(r, ["raw"])], paused: false });
      await r.sync();
      expect(await tree(r.local)).toEqual({
        "mine.txt": "mine",
        "raw/": "",
        "raw/deep/": "",
        "raw/deep/more.txt": "more",
        "raw/local.txt": "local",
        "top.txt": "top",
      });
      const remote = await r.remote();
      expect(remote.get("mine.txt")?.contentChecksum).toBe(sha("mine"));
      expect(remote.get("raw/server.txt")?.contentChecksum).toBe(sha("server"));
      expect(remote.has("raw/local.txt")).toBe(false);
      expect(r.engine.status().folderSizes.pair).toMatchObject({
        server: { bytes: 7 },
        computer: { bytes: 7 },
      });
    });

    it("trashes nothing when a synced path becomes skipped, and combines when it comes back", async () => {
      const r = await rig();
      await writeOld(r.at("docs/a.txt"), "a");
      await r.sync();
      await r.configure({ pairs: [skipping(r, ["docs"])] });
      await writeOld(r.at("docs/b.txt"), "b");
      await r.sync();
      expect(await readdir(r.trash)).toEqual([]);
      const skipped = await r.remote();
      expect(skipped.get("docs/a.txt")?.contentChecksum).toBe(sha("a"));
      expect(skipped.has("docs/b.txt")).toBe(false);
      await r.configure({ pairs: [skipping(r, [])] });
      await r.sync();
      expect((await r.remote()).get("docs/b.txt")?.contentChecksum).toBe(
        sha("b"),
      );
      expect(await readdir(r.trash)).toEqual([]);
    });
  });

  describe("ignored names", () => {
    it("keeps the server copy of a synced file once its name is ignored", async () => {
      const r = await rig();
      await writeOld(r.at("a.txt"), "alpha");
      await writeOld(r.at("cache/x.bin"), "x");
      await r.sync();
      await r.configure({ ignore: ["a.txt", "cache"] });
      await r.sync();
      await rm(r.at("a.txt"));
      await rm(r.at("cache"), { recursive: true });
      await r.sync();
      const remote = await r.remote();
      expect(remote.get("a.txt")?.contentChecksum).toBe(sha("alpha"));
      expect(remote.get("cache/x.bin")?.contentChecksum).toBe(sha("x"));
    });

    it("neither downloads nor trashes a server file with an ignored name", async () => {
      const r = await rig();
      await server.upload(r.folderId, "report.tmp", "keep me");
      await server.upload(r.folderId, "real.txt", "real");
      await r.sync();
      await r.sync();
      expect(await tree(r.local)).toEqual({ "real.txt": "real" });
      expect((await r.remote()).get("report.tmp")?.contentChecksum).toBe(
        sha("keep me"),
      );
    });

    it("never trashes the contents of a folder renamed here to an ignored name", async () => {
      const r = await rig();
      await writeOld(r.at("docs/a.txt"), "a");
      await r.sync();
      const before = (await r.remote()).get("docs/a.txt");
      await rename(r.at("docs"), r.at("docs.tmp"));
      await r.sync();
      expect((await r.remote()).get("docs/a.txt")?.id).toBe(before?.id);
      expect(await readFile(r.at("docs/a.txt"), "utf8")).toBe("a");
      expect(await readFile(r.at("docs.tmp/a.txt"), "utf8")).toBe("a");
      expect(await readdir(r.trash)).toEqual([]);
    });

    it("never trashes local files when the server renames their folder to an ignored name", async () => {
      const r = await rig();
      await writeOld(r.at("docs/a.txt"), "a");
      await r.sync();
      const folder = (await r.remote()).get("docs");
      await server.post(`/api/files/folders/${folder?.id}/rename`, {
        name: "docs.tmp",
      });
      await r.sync();
      expect(await readFile(r.at("docs/a.txt"), "utf8")).toBe("a");
      expect(await readdir(r.trash)).toEqual([]);
      const remote = await r.remote();
      expect(remote.get("docs.tmp/a.txt")?.contentChecksum).toBe(sha("a"));
      expect(remote.get("docs/a.txt")?.contentChecksum).toBe(sha("a"));
    });

    it("re-downloads, never trashes, a file renamed here to an ignored name", async () => {
      const r = await rig();
      await writeOld(r.at("draft.txt"), "draft");
      await r.sync();
      await rename(r.at("draft.txt"), r.at("draft.tmp"));
      await r.sync();
      expect((await r.remote()).get("draft.txt")?.contentChecksum).toBe(
        sha("draft"),
      );
      expect(await readFile(r.at("draft.txt"), "utf8")).toBe("draft");
    });
  });

  describe("stopped before the sync history was saved", () => {
    const settled = async (r: Awaited<ReturnType<typeof rig>>) => {
      expect(r.engine.status().conflicts).toEqual([]);
      expect(await readdir(r.trash)).toEqual([]);
      const names = await readdir(r.local, { recursive: true });
      expect(names.filter((name) => name.includes("conflict"))).toEqual([]);
    };

    it("after a download", async () => {
      const r = await rig();
      await r.interrupted(() =>
        server.upload(r.folderId, "new.txt", "from the server"),
      );
      expect(await tree(r.local)).toEqual({ "new.txt": "from the server" });
      expect((await r.remote()).size).toBe(1);
      await settled(r);
    });

    it("after an upload", async () => {
      const r = await rig();
      await r.interrupted(() => writeOld(r.at("new.txt"), "from here"));
      const remote = await r.remote();
      expect(remote.size).toBe(1);
      expect(remote.get("new.txt")?.contentChecksum).toBe(sha("from here"));
      await settled(r);
    });

    it("after an edit was uploaded", async () => {
      const r = await rig();
      await writeOld(r.at("a.txt"), "one");
      await r.sync();
      const id = (await r.remote()).get("a.txt")?.id;
      await r.interrupted(() => writeOld(r.at("a.txt"), "two"));
      const after = (await r.remote()).get("a.txt");
      expect(after?.id).toBe(id);
      expect(after?.contentChecksum).toBe(sha("two"));
      await settled(r);
    });

    it("after a server edit was downloaded", async () => {
      const r = await rig();
      await writeOld(r.at("a.txt"), "one");
      await r.sync();
      await r.interrupted(() => server.upload(r.folderId, "a.txt", "two"));
      expect(await tree(r.local)).toEqual({ "a.txt": "two" });
      await settled(r);
    });

    it("after a server rename was repeated here", async () => {
      const r = await rig();
      await writeOld(r.at("docs/a.txt"), "a");
      await r.sync();
      const folder = (await r.remote()).get("docs");
      await r.interrupted(async () => {
        await server.post(`/api/files/folders/${folder?.id}/rename`, {
          name: "papers",
        });
      });
      expect(await tree(r.local)).toEqual({
        "papers/": "",
        "papers/a.txt": "a",
      });
      expect((await r.remote()).get("papers")?.id).toBe(folder?.id);
      await settled(r);
    });

    it("after a local rename was repeated on the server", async () => {
      const r = await rig();
      await writeOld(r.at("a.txt"), "a");
      await r.sync();
      const id = (await r.remote()).get("a.txt")?.id;
      await r.interrupted(() => rename(r.at("a.txt"), r.at("b.txt")));
      const remote = await r.remote();
      expect([...remote.keys()]).toEqual(["b.txt"]);
      expect(remote.get("b.txt")?.id).toBe(id);
      await settled(r);
    });

    it("between moving a file on the server and renaming it", async () => {
      const r = await rig();
      await writeOld(r.at("A/old.txt"), "moving");
      await mkdir(r.at("B"));
      await r.sync();
      const remote = await r.remote();
      const file = remote.get("A/old.txt");
      // Here: moved and renamed. Server: only the move went through.
      await rename(r.at("A/old.txt"), r.at("B/new.txt"));
      await server.post(`/api/files/files/${file?.id}/move`, {
        destinationFolderId: remote.get("B")?.id,
      });
      await r.sync();
      const after = await r.remote();
      expect(after.get("B/new.txt")?.id).toBe(file?.id);
      expect([...after.keys()].sort()).toEqual(["A", "B", "B/new.txt"]);
      expect(await tree(r.local)).toEqual({
        "A/": "",
        "B/": "",
        "B/new.txt": "moving",
      });
      await settled(r);
    });

    it("after a delete on each side was repeated on the other", async () => {
      const r = await rig();
      await writeOld(r.at("mine.txt"), "m");
      await writeOld(r.at("theirs.txt"), "t");
      await r.sync();
      const theirs = (await r.remote()).get("theirs.txt");
      await r.interrupted(async () => {
        await rm(r.at("mine.txt"));
        await server.post(`/api/files/files/${theirs?.id}/trash`);
      });
      expect(await tree(r.local)).toEqual({});
      expect((await r.remote()).size).toBe(0);
      // The engine trashed theirs.txt here in the first run.
      expect((await readdir(r.trash)).length).toBe(1);
    });
  });

  describe("failures during transfers", () => {
    it("reports a file it cannot read, keeps its server copy, and syncs the rest", async () => {
      const r = await rig();
      await writeOld(r.at("locked.txt"), "one");
      await r.sync();
      await writeOld(r.at("locked.txt"), "two");
      await chmod(r.at("locked.txt"), 0o000);
      await writeOld(r.at("other.txt"), "other");
      try {
        await r.sync();
        const remote = await r.remote();
        expect(remote.get("locked.txt")?.contentChecksum).toBe(sha("one"));
        expect(remote.get("other.txt")?.contentChecksum).toBe(sha("other"));
        expect(r.engine.status().state).toBe("idle");
        expect(
          r.engine.status().issues.some((each) => each.rel === "locked.txt"),
        ).toBe(true);
      } finally {
        await chmod(r.at("locked.txt"), 0o644);
      }
      await r.sync();
      expect((await r.remote()).get("locked.txt")?.contentChecksum).toBe(
        sha("two"),
      );
    });

    it("reports a folder it cannot write to and downloads the rest", async () => {
      const r = await rig();
      await writeOld(r.at("shut/a.txt"), "a");
      await r.sync();
      const shut = (await r.remote()).get("shut");
      await chmod(r.at("shut"), 0o555);
      await server.upload(shut?.id ?? "", "b.txt", "b");
      await server.upload(r.folderId, "c.txt", "c");
      try {
        await r.sync();
        expect(await readFile(r.at("c.txt"), "utf8")).toBe("c");
        expect(existsSync(r.at("shut/b.txt"))).toBe(false);
        expect(r.engine.status().state).toBe("idle");
        expect(
          r.engine.status().issues.some((each) => each.rel === "shut/b.txt"),
        ).toBe(true);
      } finally {
        await chmod(r.at("shut"), 0o755);
      }
      await r.sync();
      expect(await readFile(r.at("shut/b.txt"), "utf8")).toBe("b");
      expect(await readdir(r.at("shut"))).toEqual(["a.txt", "b.txt"]);
    });

    it("stops cleanly when the device is signed out mid-upload, leaving no partial file", async () => {
      const own = await signInDevice();
      const r = await rig("two-way", undefined, {
        token: own,
        uploadLimitKBps: 8 * 1024,
      });
      const big = randomBytes(40 * 1024 * 1024);
      await writeFile(r.at("big.bin"), big);
      const past = new Date(Date.now() - 60_000);
      await utimes(r.at("big.bin"), past, past);
      const syncing = r.engine.syncNow();
      // Sign out once some bytes are on their way.
      await transferStarted(r.engine);
      await fetch(new URL("/api/auth/sign-out", origin), {
        method: "POST",
        headers: { authorization: `Bearer ${own}` },
      });
      await syncing;
      expect(r.events.some((event) => event.type === "signed-out")).toBe(true);
      expect(r.engine.status().state).toBe("signed-out");
      expect((await r.remote()).has("big.bin")).toBe(false);
      // The revoked device could not cancel its upload; the owner can.
      for (const id of pendingSessions(r.root)) {
        await web(`/api/uploads/sessions/${id}`, { method: "DELETE" });
      }
      expect(
        createHash("sha256")
          .update(await readFile(r.at("big.bin")))
          .digest("hex"),
      ).toBe(createHash("sha256").update(big).digest("hex"));
    });

    it("finishes an interrupted upload-only edit as keep-mine after the server changed", async () => {
      const r = await rig("upload", undefined, { uploadLimitKBps: 8 * 1024 });
      await writeOld(r.at("report.txt"), "base");
      await r.sync();
      const original = (await r.remote()).get("report.txt");
      // More than one 32 MB piece: the speed limit sends the first at once and
      // holds the next, so the restart lands mid-upload.
      const edit = randomBytes(40 * 1024 * 1024);
      await writeFile(r.at("report.txt"), edit);
      const past = new Date(Date.now() - 60_000);
      await utimes(r.at("report.txt"), past, past);
      const syncing = r.engine.syncNow();
      await transferStarted(r.engine);
      let replacement: string | undefined;
      await r.restart(async () => {
        await syncing;
        [replacement] = pendingSessions(r.root);
        expect(replacement).toBeDefined();
        await server.upload(r.folderId, "report.txt", "server edit");
      });
      await r.configure({ uploadLimitKBps: null });
      await r.sync();
      const after = (await r.remote()).get("report.txt");
      expect(after?.id).toBe(original?.id);
      expect(after?.contentChecksum).toBe(
        createHash("sha256").update(edit).digest("hex"),
      );
      // The server's edit stays as an older version, not under the old session.
      const versions = (await (
        await fetch(new URL(`/api/files/files/${after?.id}/versions`, origin), {
          headers: { cookie, origin: origin ?? "" },
        })
      ).json()) as { versions: { sizeBytes: number }[] };
      expect(versions.versions.map((version) => version.sizeBytes)).toContain(
        "server edit".length,
      );
      const old = await fetch(
        new URL(`/api/uploads/sessions/${replacement}`, origin),
        { headers: { cookie, origin: origin ?? "" } },
      );
      expect(old.status).toBe(404);
    });

    it("stops a pass before its next upload when an ignore rule is added", async () => {
      // One request at a time, each with a full group of 32 files.
      const r = await rig("two-way", undefined, {
        uploadLimitKBps: 1024,
        filesAtOnce: 1,
      });
      const group = 32;
      const count = group + 8;
      for (let index = 0; index < count; index += 1) {
        await writeOld(r.at(`f${index}.bin`), "x".repeat(64 * 1024));
      }
      const syncing = r.engine.syncNow();
      await transferStarted(r.engine);
      const done = finished(r.engine);
      await r.configure({ ignore: ["*.bin"] });
      await syncing;
      // Only what had finished, plus the group already on its way.
      const sent = (await r.remote()).size;
      expect(sent).toBeLessThanOrEqual(done + group);
      expect(sent).toBeLessThan(count);
      await r.sync();
      expect((await r.remote()).size).toBe(sent);
    });

    it("cancels unfinished uploads when stopping for a sign-out", async () => {
      // Slow enough that the second chunk waits far longer than a stop may.
      const r = await rig("two-way", undefined, { uploadLimitKBps: 100 });
      await writeFile(r.at("big.bin"), randomBytes(40 * 1024 * 1024));
      const past = new Date(Date.now() - 60_000);
      await utimes(r.at("big.bin"), past, past);
      const syncing = r.engine.syncNow();
      await transferStarted(r.engine);
      const [session] = pendingSessions(r.root);
      expect(session).toBeDefined();
      await r.engine.stop({ cancelUploads: true });
      await syncing;
      const status = await fetch(
        new URL(`/api/uploads/sessions/${session}`, origin),
        { headers: { cookie, origin: origin ?? "" } },
      );
      expect(status.status).toBe(404);
      expect((await r.remote()).has("big.bin")).toBe(false);
    });

    const sessionGone = async (session: string | undefined) => {
      const status = await fetch(
        new URL(`/api/uploads/sessions/${session}`, origin),
        { headers: { cookie, origin: origin ?? "" } },
      );
      return status.status === 404;
    };

    it("cancels an unfinished upload once its file is deleted", async () => {
      const r = await rig("two-way", undefined, { uploadLimitKBps: 100 });
      await writeFile(r.at("big.bin"), randomBytes(40 * 1024 * 1024));
      const past = new Date(Date.now() - 60_000);
      await utimes(r.at("big.bin"), past, past);
      const syncing = r.engine.syncNow();
      await transferStarted(r.engine);
      const [session] = pendingSessions(r.root);
      expect(session).toBeDefined();
      await r.restart(async () => {
        await syncing;
        await rm(r.at("big.bin"));
      });
      await r.sync();
      expect(await sessionGone(session)).toBe(true);
      expect(pendingSessions(r.root)).toEqual([]);
    });

    it("cancels the unfinished uploads of a folder that stops syncing", async () => {
      const r = await rig("two-way", undefined, { uploadLimitKBps: 100 });
      await writeFile(r.at("big.bin"), randomBytes(40 * 1024 * 1024));
      const past = new Date(Date.now() - 60_000);
      await utimes(r.at("big.bin"), past, past);
      const syncing = r.engine.syncNow();
      await transferStarted(r.engine);
      const [session] = pendingSessions(r.root);
      expect(session).toBeDefined();
      await r.restart(() => syncing);
      await r.configure({ pairs: [] });
      await r.engine.syncNow();
      expect(await sessionGone(session)).toBe(true);
      expect(pendingSessions(r.root)).toEqual([]);
    });

    it("stops transfers on quit, and a restart completes them", async () => {
      const r = await rig("two-way", undefined, { downloadLimitKBps: 2048 });
      for (const name of ["a", "b", "c", "d", "e", "f"]) {
        await server.upload(r.folderId, `${name}.bin`, "x".repeat(1024 * 1024));
      }
      const syncing = r.engine.syncNow();
      await new Promise((resolve) => setTimeout(resolve, 500));
      await r.restart(async () => {
        await syncing;
        const names = await readdir(r.local);
        expect(names.some((name) => name.startsWith(".staaash-part-"))).toBe(
          false,
        );
      });
      await r.sync();
      expect((await readdir(r.local)).sort()).toEqual(
        ["a", "b", "c", "d", "e", "f"].map((name) => `${name}.bin`),
      );
    });

    it("stops before the next action when a folder stops syncing mid-pass", async () => {
      const r = await rig("two-way", undefined, { downloadLimitKBps: 2048 });
      for (const name of ["a", "b", "c", "d", "e", "f", "g", "h"]) {
        await server.upload(r.folderId, `${name}.bin`, "x".repeat(1024 * 1024));
      }
      const syncing = r.engine.syncNow();
      await transferStarted(r.engine);
      const done = finished(r.engine);
      await r.configure({ pairs: [] });
      await syncing;
      // Only what had finished, plus the transfers already running.
      const names = await readdir(r.local);
      expect(names.length).toBeLessThanOrEqual(done + 4);
      expect(names.length).toBeLessThan(8);
      expect(r.engine.status().fileCount).toBe(0);
    });
  });
});
