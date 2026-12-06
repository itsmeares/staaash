import { createHash } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  symlink,
  truncate,
  utimes,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import { ApiError, type Api } from "../engine/api";
import {
  KEEP_SAVED_MS,
  OPEN_MAX_BYTES,
  OpenFiles,
  parseOpenLink,
  runsCode,
} from "./open-files";

const SERVER = "https://drive.example.test";
const link = (ticket: string, server = SERVER) =>
  `staaash://open?server=${encodeURIComponent(server)}&ticket=${ticket}`;
const exists = (file: string) =>
  stat(file).then(
    () => true,
    () => false,
  );
const sha = (text: string) => createHash("sha256").update(text).digest("hex");

type ServerFile = {
  id: string;
  name: string;
  folderId: string;
  rev: number;
  body: string;
  locked?: boolean;
};

/** A drive in memory with the calls opening a file makes. */
const fakeServer = () => {
  const files = new Map<string, ServerFile>();
  const folders = new Set(["root", "docs"]);
  const replies = new Map<string, unknown>();
  const uploads = new Map<string, { id: string; name: string }>();
  const saves: { id: string; rev: number; key: string }[] = [];
  let offline = false;
  let next = 1;
  const file = (id: string) => {
    const found = files.get(id);
    if (!found || found.locked) throw new ApiError(404, "Not found.");
    return found;
  };
  const view = (each: ServerFile) => ({
    id: each.id,
    folderId: each.folderId,
    name: each.name,
    sizeBytes: Buffer.byteLength(each.body),
    storageRevision: each.rev,
  });
  const api = {
    openFile: async (ticket: string) => {
      const each = file(ticket);
      return {
        file: {
          ...view(each),
          mimeType: "application/octet-stream",
          checksum: sha(each.body),
        },
      };
    },
    download: async (id: string) => new Response(file(id).body).body!,
    saveContent: async (id: string, rev: number, body: Buffer, key: string) => {
      if (offline) throw new TypeError("fetch failed");
      saves.push({ id, rev, key });
      if (replies.has(key)) return replies.get(key);
      const each = file(id);
      if (each.rev !== rev)
        throw new ApiError(409, "Changed.", "REVISION_MISMATCH", {
          details: {
            id: each.id,
            storageRevision: each.rev,
            contentChecksum: sha(each.body),
            parentId: each.folderId,
          },
        });
      each.body = body.toString();
      each.rev += 1;
      const reply = view(each);
      replies.set(key, reply);
      return reply;
    },
    uploadSmall: async (
      input: {
        folderId: string;
        name: string;
        idempotencyKey?: string;
      },
      body: Buffer,
    ) => {
      if (!folders.has(input.folderId)) throw new ApiError(404, "No folder.");
      // Like the server: a key replays only the same request.
      const before = input.idempotencyKey && uploads.get(input.idempotencyKey);
      if (before && before.name !== input.name)
        throw new ApiError(409, "Reused.", "STORAGE_IDEMPOTENCY_KEY_REUSED");
      if (before) return view(files.get(before.id)!);
      const id = `new${next++}`;
      if (input.idempotencyKey)
        uploads.set(input.idempotencyKey, { id, name: input.name });
      files.set(id, {
        id,
        name: input.name,
        folderId: input.folderId,
        rev: 1,
        body: body.toString(),
      });
      return view(files.get(id)!);
    },
    lockedIds: async (ids: string[]) => ({
      ids: ids.filter((id) => files.get(id)?.locked),
    }),
    folders: async () => ({
      folders: [...folders].map((id) => ({ id, isFilesRoot: id === "root" })),
    }),
  };
  return {
    api: api as unknown as Api,
    files,
    folders,
    saves,
    setOffline: (value: boolean) => (offline = value),
  };
};

let dir: string;
let server: ReturnType<typeof fakeServer>;
let now: number;
let notes: string[];
let bodies: string[];
let opened: string[];
let synced: string | null;
let files: OpenFiles;
let account: string;
let edits: number;
let folder: string;
let lastSignal: AbortSignal | undefined;

const make = () =>
  new OpenFiles({
    api: (signal) => {
      lastSignal = signal;
      return server.api;
    },
    serverUrl: () => SERVER,
    folder: () => folder,
    recordsFile: () =>
      account ? path.join(dir, "records", `${account}.json`) : null,
    deviceName: () => "Laptop",
    findSynced: async () => synced,
    openPath: async (file) => {
      opened.push(file);
      return "";
    },
    trash: async (file) => {
      await mkdir(path.join(dir, "trash"), { recursive: true });
      await rename(
        file,
        path.join(dir, "trash", `${Date.now()}-${path.basename(file)}`),
      );
    },
    notify: (title, body) => {
      notes.push(title);
      bodies.push(body);
    },
    log: () => {},
    now: () => now,
  });

/** Writes the copy as a program would, with a new modified time. */
const edit = async (file: string, text: string) => {
  await writeFile(file, text);
  edits += 1;
  const when = new Date(now + edits * 1000);
  await utimes(file, when, when);
};

beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), "open-files-"));
  server = fakeServer();
  now = Date.UTC(2026, 11, 6, 12);
  notes = [];
  bodies = [];
  opened = [];
  synced = null;
  account = "me";
  edits = 0;
  folder = path.join(dir, "Open files");
  server.files.set("f1", {
    id: "f1",
    name: "report.docx",
    folderId: "docs",
    rev: 3,
    body: "v3",
  });
  files = make();
});

afterEach(async () => {
  files.stop();
  await rm(dir, { recursive: true, force: true });
});

describe("links", () => {
  it("reads only staaash://open links with a web server and a ticket", () => {
    expect(parseOpenLink(link("t1"))).toEqual({ server: SERVER, ticket: "t1" });
    expect(
      parseOpenLink("staaash://open?server=file:///etc&ticket=t"),
    ).toBeNull();
    expect(
      parseOpenLink(`staaash://other?server=${SERVER}&ticket=t`),
    ).toBeNull();
    expect(parseOpenLink(`https://open?server=${SERVER}&ticket=t`)).toBeNull();
    expect(parseOpenLink(`staaash://open?server=${SERVER}`)).toBeNull();
  });

  it("knows programs and scripts by name", () => {
    expect(runsCode("setup.EXE")).toBe(true);
    expect(runsCode("install.sh")).toBe(true);
    expect(runsCode("report.docx")).toBe(false);
  });
});

describe("opening", () => {
  it("opens a copy and sends each save back at its revision", async () => {
    await files.openLink(link("f1"));
    const copy = path.join(dir, "Open files", "report.docx");
    expect(opened).toEqual([copy]);
    expect(await readFile(copy, "utf8")).toBe("v3");

    await edit(copy, "mine 1");
    await files.sweep();
    await edit(copy, "mine 2");
    await files.sweep();
    expect(server.files.get("f1")).toMatchObject({ rev: 5, body: "mine 2" });
    expect(server.saves.map((save) => save.rev)).toEqual([3, 4]);
    expect(notes).toEqual(["Saved to Staaash"]);
  });

  it("opens the synced copy when a two-way folder holds it", async () => {
    synced = "/home/me/Staaash/report.docx";
    await files.openLink(link("f1"));
    expect(opened).toEqual([synced]);
    expect(await readdir(dir)).toEqual([]);
  });

  it("refuses another server, programs and missing files", async () => {
    await files.openLink(link("f1", "https://other.example.test"));
    server.files.set("p1", {
      id: "p1",
      name: "setup.exe",
      folderId: "docs",
      rev: 1,
      body: "MZ",
    });
    await files.openLink(link("p1"));
    await files.openLink(link("gone"));
    await files.openLink("staaash://open?ticket=t");
    expect(opened).toEqual([]);
    expect(notes).toEqual(Array(4).fill("Couldn't open the file"));
  });

  it("numbers a second file with the same name", async () => {
    server.files.set("f2", { ...server.files.get("f1")!, id: "f2" });
    await files.openLink(link("f1"));
    await files.openLink(link("f2"));
    expect(opened.map((file) => path.basename(file))).toEqual([
      "report.docx",
      "report (2).docx",
    ]);
  });

  it("gives two same-named files opened at once their own copies", async () => {
    server.files.set("f2", {
      ...server.files.get("f1")!,
      id: "f2",
      body: "other",
    });
    await Promise.all([files.openLink(link("f1")), files.openLink(link("f2"))]);
    expect(await readFile(opened[0], "utf8")).toBe("v3");
    expect(await readFile(opened[1], "utf8")).toBe("other");
  });

  it("brings an unchanged copy up to date, and keeps unsent changes", async () => {
    await files.openLink(link("f1"));
    server.files.get("f1")!.body = "v4";
    server.files.get("f1")!.rev = 4;
    await files.openLink(link("f1"));
    // The old copy went to the trash; the new one has another name.
    const copy = opened[1];
    expect(copy).not.toBe(opened[0]);
    expect(await readFile(copy, "utf8")).toBe("v4");
    expect(await readdir(path.join(dir, "trash"))).toHaveLength(1);

    server.setOffline(true);
    await edit(copy, "mine");
    await files.sweep();
    server.setOffline(false);
    await files.openLink(link("f1"));
    expect(await readFile(copy, "utf8")).toBe("mine");
    expect(server.files.get("f1")).toMatchObject({ body: "mine", rev: 5 });
  });
});

describe("saving when the server changed", () => {
  it("keeps both: the save becomes a copy, and later saves go to it", async () => {
    await files.openLink(link("f1"));
    const copy = opened[0];
    Object.assign(server.files.get("f1")!, { rev: 9, body: "theirs" });
    await edit(copy, "mine");
    await files.sweep();
    const conflict = [...server.files.values()].find(
      (each) => each.id !== "f1",
    )!;
    expect(conflict).toMatchObject({ folderId: "docs", body: "mine" });
    expect(conflict.name).toMatch(/^report \(.*Laptop.*\)\.docx$/);
    expect(server.files.get("f1")).toMatchObject({ rev: 9, body: "theirs" });
    expect(notes).toContain("Saved as a copy");

    await edit(copy, "mine again");
    await files.sweep();
    expect(server.files.get(conflict.id)?.body).toBe("mine again");
  });

  it("tries again when the copy for a clash fails to upload", async () => {
    await files.openLink(link("f1"));
    Object.assign(server.files.get("f1")!, { rev: 9, body: "theirs" });
    await edit(opened[0], "mine");
    const upload = server.api.uploadSmall;
    server.api.uploadSmall = async () => {
      throw new TypeError("fetch failed");
    };
    await files.sweep();
    expect(notes).toContain("Couldn't save to Staaash yet");
    expect((await files.info()).unsent).toBe(1);

    server.api.uploadSmall = upload;
    await files.sweep();
    expect(server.files.size).toBe(2);
    expect((await files.info()).unsent).toBe(0);
  });

  it("retries a clash copy whose answer was lost under its first name", async () => {
    await files.openLink(link("f1"));
    Object.assign(server.files.get("f1")!, { rev: 9, body: "theirs" });
    await edit(opened[0], "mine");
    const upload = server.api.uploadSmall;
    server.api.uploadSmall = async (...args) => {
      await upload(...args);
      throw new TypeError("fetch failed");
    };
    await files.sweep();
    server.api.uploadSmall = upload;
    // A new name now would be refused under the same key; the first one is reused.
    now += 5 * 60_000;
    await files.sweep();
    expect(server.files.size).toBe(2);
    expect((await files.info()).unsent).toBe(0);
  });

  it("resends a clash copy whose answer was lost after the file was deleted", async () => {
    await files.openLink(link("f1"));
    Object.assign(server.files.get("f1")!, { rev: 9, body: "theirs" });
    await edit(opened[0], "mine");
    const upload = server.api.uploadSmall;
    server.api.uploadSmall = async (...args) => {
      await upload(...args);
      throw new TypeError("fetch failed");
    };
    await files.sweep();
    server.api.uploadSmall = upload;
    server.files.delete("f1");
    await files.sweep();
    expect([...server.files.values()].map((each) => each.body)).toEqual([
      "mine",
    ]);
    expect((await files.info()).unsent).toBe(0);
  });

  it("keeps a clash copy headed to Files after its folder comes back", async () => {
    await files.openLink(link("f1"));
    Object.assign(server.files.get("f1")!, {
      rev: 9,
      body: "theirs",
      folderId: "archive",
    });
    await edit(opened[0], "mine");
    const upload = server.api.uploadSmall;
    server.api.uploadSmall = async (...args) => {
      await upload(...args);
      throw new TypeError("fetch failed");
    };
    await files.sweep();
    server.api.uploadSmall = upload;
    server.folders.add("archive");
    await files.sweep();
    const copies = [...server.files.values()].filter(
      (each) => each.id !== "f1",
    );
    expect(copies.map((each) => each.folderId)).toEqual(["root"]);
    expect((await files.info()).unsent).toBe(0);
  });

  it("keeps a deleted file's save headed to Files after its folder comes back", async () => {
    await files.openLink(link("f1"));
    server.files.delete("f1");
    server.folders.delete("docs");
    await edit(opened[0], "mine");
    const upload = server.api.uploadSmall;
    server.api.uploadSmall = async (...args) => {
      await upload(...args);
      throw new TypeError("fetch failed");
    };
    await files.sweep();
    server.api.uploadSmall = upload;
    server.folders.add("docs");
    await files.sweep();
    expect([...server.files.values()].map((each) => each.folderId)).toEqual([
      "root",
    ]);
    expect(bodies.at(-1)).toContain("was deleted in Staaash");
  });

  it("never sends a clash copy after the file went into Locked", async () => {
    await files.openLink(link("f1"));
    Object.assign(server.files.get("f1")!, { rev: 9, body: "theirs" });
    await edit(opened[0], "mine");
    const upload = server.api.uploadSmall;
    server.api.uploadSmall = async () => {
      throw new TypeError("fetch failed");
    };
    await files.sweep();
    server.api.uploadSmall = upload;
    server.files.get("f1")!.locked = true;
    await files.sweep();
    expect(server.files.size).toBe(1);
    expect(notes).toContain("Moved into Locked");
    expect(await readFile(opened[0], "utf8")).toBe("mine");
  });

  it("puts a clash copy in the folder the file is in now", async () => {
    await files.openLink(link("f1"));
    Object.assign(server.files.get("f1")!, {
      rev: 9,
      body: "theirs",
      folderId: "root",
    });
    await edit(opened[0], "mine");
    await files.sweep();
    const copy = [...server.files.values()].find((each) => each.id !== "f1");
    expect(copy?.folderId).toBe("root");
  });

  it("says so when a clash copy went to Files because its folder is gone", async () => {
    await files.openLink(link("f1"));
    Object.assign(server.files.get("f1")!, {
      rev: 9,
      body: "theirs",
      folderId: "archive",
    });
    await edit(opened[0], "mine");
    await files.sweep();
    const copy = [...server.files.values()].find((each) => each.id !== "f1");
    expect(copy?.folderId).toBe("root");
    expect(bodies.at(-1)).toContain("in Files, since its folder is gone,");
  });

  it("saves over a rename, which only moved the revision", async () => {
    await files.openLink(link("f1"));
    server.files.get("f1")!.rev = 4;
    await edit(opened[0], "mine");
    await files.sweep();
    expect(server.files.size).toBe(1);
    expect(server.files.get("f1")).toMatchObject({ rev: 5, body: "mine" });
  });

  it("saves the next edit over its own save whose answer was lost", async () => {
    await files.openLink(link("f1"));
    await edit(opened[0], "first");
    const save = server.api.saveContent;
    server.api.saveContent = async (...args) => {
      await save(...args);
      throw new TypeError("fetch failed");
    };
    await files.sweep();
    server.api.saveContent = save;
    await edit(opened[0], "second");
    await files.sweep();
    expect(server.files.size).toBe(1);
    expect(server.files.get("f1")).toMatchObject({ rev: 5, body: "second" });
  });

  it("saves a deleted file again in its folder, or in Files", async () => {
    await files.openLink(link("f1"));
    server.files.delete("f1");
    await edit(opened[0], "mine");
    await files.sweep();
    expect([...server.files.values()]).toEqual([
      expect.objectContaining({ folderId: "docs", name: "report.docx" }),
    ]);

    server.files.clear();
    server.folders.delete("docs");
    await edit(opened[0], "mine again");
    await files.sweep();
    expect([...server.files.values()]).toEqual([
      expect.objectContaining({ folderId: "root", body: "mine again" }),
    ]);
  });

  it("never saves a file that went into Locked, and never deletes its copy", async () => {
    await files.openLink(link("f1"));
    server.files.get("f1")!.locked = true;
    // Open for over a week before this save.
    now += KEEP_SAVED_MS * 2;
    await edit(opened[0], "secret");
    await files.sweep();
    expect(server.files.size).toBe(1);
    expect(notes).toContain("Moved into Locked");
    await files.sweep();
    await files.clear();
    expect(await readFile(opened[0], "utf8")).toBe("secret");
    expect((await files.info()).unsent).toBe(1);
  });

  it("treats a Locked answer to a save like a move into Locked", async () => {
    await files.openLink(link("f1"));
    server.files.get("f1")!.locked = true;
    const save = server.api.saveContent;
    server.api.saveContent = async () => {
      throw new ApiError(403, "Locked is closed.", "LOCKED");
    };
    await edit(opened[0], "secret");
    await files.sweep();
    server.api.saveContent = save;
    expect(notes).toContain("Moved into Locked");
    expect(server.files.size).toBe(1);
  });

  it("says once that a copy grew too big to save, and keeps it", async () => {
    await files.openLink(link("f1"));
    // Sparse, so the test writes almost nothing.
    await truncate(opened[0], OPEN_MAX_BYTES + 1);
    await files.sweep();
    now += KEEP_SAVED_MS * 2;
    await files.sweep();
    expect(notes).toEqual(["Too big to save to Staaash"]);
    expect(server.saves).toEqual([]);
    expect(await exists(opened[0])).toBe(true);

    await edit(opened[0], "smaller");
    await files.sweep();
    expect(server.files.get("f1")?.body).toBe("smaller");
  });

  it("resends a save whose answer was lost with the same key", async () => {
    await files.openLink(link("f1"));
    await edit(opened[0], "mine");
    const save = server.api.saveContent;
    server.api.saveContent = async (...args) => {
      await save(...args);
      throw new TypeError("fetch failed");
    };
    await files.sweep();
    server.api.saveContent = save;
    await files.sweep();
    expect(server.saves).toHaveLength(2);
    expect(server.saves[0].key).toBe(server.saves[1].key);
    expect(server.files.get("f1")).toMatchObject({ rev: 4, body: "mine" });
  });
});

describe("cleanup", () => {
  it("deletes a copy a week after its last save, unless unsent or open", async () => {
    await files.openLink(link("f1"));
    const copy = opened[0];
    now += KEEP_SAVED_MS - 1;
    await files.sweep();
    expect((await files.info()).files).toBe(1);

    await writeFile(path.join(dir, "Open files", ".~lock.report.docx#"), "");
    now += 2;
    await files.sweep();
    expect((await files.info()).files).toBe(1);

    await rm(path.join(dir, "Open files", ".~lock.report.docx#"));
    await files.sweep();
    expect(await readdir(path.dirname(copy))).toEqual([]);
  });

  it("downloads again when the week's cleanup takes the copy being opened", async () => {
    await files.openLink(link("f1"));
    now += KEEP_SAVED_MS * 2;
    await Promise.all([files.sweep(), files.openLink(link("f1"))]);
    expect(await exists(opened.at(-1)!)).toBe(true);
  });

  it.skipIf(process.platform === "win32")(
    "takes the next name after a link that points nowhere",
    async () => {
      await mkdir(folder, { recursive: true });
      await symlink(
        path.join(dir, "nowhere"),
        path.join(folder, "report.docx"),
      );
      await files.openLink(link("f1"));
      expect(path.basename(opened[0])).toBe("report (2).docx");
    },
  );

  it("doesn't wait for a save the server never answers to sign out", async () => {
    await files.openLink(link("f1"));
    await edit(opened[0], "mine");
    const save = server.api.saveContent;
    let asked!: () => void;
    const saving = new Promise<void>((done) => {
      asked = done;
    });
    server.api.saveContent = () => {
      const signal = lastSignal!;
      asked();
      return new Promise((_, reject) =>
        signal.addEventListener("abort", () => reject(signal.reason)),
      );
    };
    const sweeping = files.sweep();
    await saving;
    await files.reset();
    await sweeping;
    expect(notes).toEqual(["Some opened files weren't saved to Staaash"]);

    server.api.saveContent = save;
    await files.start();
    expect(server.files.get("f1")?.body).toBe("mine");
  });

  it("starts the week over when a copy is opened again", async () => {
    await files.openLink(link("f1"));
    now += KEEP_SAVED_MS * 2;
    await files.openLink(link("f1"));
    await files.sweep();
    expect(await readFile(opened[1], "utf8")).toBe("v3");
  });

  it("opens files after a damaged records file, and keeps it aside", async () => {
    await mkdir(path.join(dir, "records"));
    await writeFile(path.join(dir, "records", "me.json"), "{not json");
    await files.start();
    await files.openLink(link("f1"));
    expect(opened).toHaveLength(1);
    const kept = (await readdir(path.join(dir, "records"))).find((name) =>
      name.startsWith("me.json.damaged-"),
    );
    expect(await readFile(path.join(dir, "records", kept!), "utf8")).toBe(
      "{not json",
    );
  });

  it("opens a new copy when the folder with the old one was deleted", async () => {
    await files.openLink(link("f1"));
    await rm(path.join(dir, "Open files"), { recursive: true });
    await files.openLink(link("f1"));
    expect(await readFile(opened[1], "utf8")).toBe("v3");
  });

  it("keeps a week-old copy that was just saved", async () => {
    await files.openLink(link("f1"));
    now += KEEP_SAVED_MS * 2;
    await edit(opened[0], "mine");
    await files.sweep();
    expect(server.files.get("f1")?.body).toBe("mine");
    expect(await readFile(opened[0], "utf8")).toBe("mine");
  });

  it("doesn't make the folder again on a drive that is unplugged", async () => {
    folder = path.join(dir, "usb", "Open files");
    await mkdir(folder, { recursive: true });
    await files.openLink(link("f1"));
    server.setOffline(true);
    await edit(opened[0], "mine");
    await files.sweep();
    await rename(path.join(dir, "usb"), path.join(dir, "usb-out"));
    await files.openLink(link("f1"));
    await files.sweep();
    expect(notes).toContain("Couldn't open the file");
    expect(await exists(path.join(dir, "usb"))).toBe(false);
    await rename(path.join(dir, "usb-out"), path.join(dir, "usb"));
    server.setOffline(false);
    await files.sweep();
    expect(server.files.get("f1")?.body).toBe("mine");
  });

  it("keeps track of copies while only an empty mount point is left", async () => {
    folder = path.join(dir, "usb", "Open files");
    await mkdir(folder, { recursive: true });
    await files.openLink(link("f1"));
    server.setOffline(true);
    await edit(opened[0], "mine");
    await files.sweep();
    // Unmounted: the drive's folder goes, the mount point stays.
    await rename(folder, path.join(dir, "drive"));
    await files.openLink(link("f1"));
    await files.sweep();
    // Mounted again over the folder made meanwhile.
    await rm(folder, { recursive: true });
    await rename(path.join(dir, "drive"), folder);
    server.setOffline(false);
    await files.sweep();
    expect(server.files.get("f1")?.body).toBe("mine");
  });

  it("keeps a copy whose folder couldn't be told apart when it was saved", async () => {
    await files.openLink(link("f1"));
    files.stop();
    const records = path.join(dir, "records", "me.json");
    const [record] = JSON.parse(await readFile(records, "utf8"));
    await writeFile(records, JSON.stringify([{ ...record, folder: null }]));
    await rm(path.join(dir, "Open files"), { recursive: true });
    files = make();
    await files.start();
    expect(JSON.parse(await readFile(records, "utf8"))).toHaveLength(1);
  });

  it("opens nothing until the account is known", async () => {
    account = "";
    await files.openLink(link("f1"));
    expect(opened).toEqual([]);
    expect(bodies.at(-1)).toContain("still finding your account");
  });

  it("keeps track of copies on a folder that went away for a while", async () => {
    await files.openLink(link("f1"));
    await edit(opened[0], "mine");
    const folder = path.join(dir, "Open files");
    server.setOffline(true);
    await files.sweep();
    await rename(folder, `${folder}-unplugged`);
    server.setOffline(false);
    await files.sweep();
    await rename(`${folder}-unplugged`, folder);
    await files.sweep();
    expect(server.files.get("f1")?.body).toBe("mine");
  });

  it("never writes a newer version over the old copy's path", async () => {
    await files.openLink(link("f1"));
    Object.assign(server.files.get("f1")!, { rev: 4, body: "v4" });
    const download = server.api.download;
    // The program still holding the old copy saves while the new one downloads.
    server.api.download = async (...args) => {
      await writeFile(opened[0], "mine");
      return download(...args);
    };
    await files.openLink(link("f1"));
    server.api.download = download;
    expect(await readFile(opened[0], "utf8")).toBe("mine");
    expect(await readFile(opened[1], "utf8")).toBe("v4");
  });

  it("keeps a late save to a name an older copy had, across two updates", async () => {
    await files.openLink(link("f1"));
    const first = opened[0];
    Object.assign(server.files.get("f1")!, { rev: 4, body: "v4" });
    await files.openLink(link("f1"));
    Object.assign(server.files.get("f1")!, { rev: 5, body: "v5" });
    const download = server.api.download;
    // The program that had the first copy saves to its name again.
    server.api.download = async (...args) => {
      await writeFile(first, "late");
      return download(...args);
    };
    await files.openLink(link("f1"));
    server.api.download = download;
    expect(await readFile(first, "utf8")).toBe("late");
    expect(new Set(opened).size).toBe(3);
    expect(await readFile(opened[2], "utf8")).toBe("v5");
  });

  it("opens a changed copy as it is when a newer version exists", async () => {
    await files.openLink(link("f1"));
    server.setOffline(true);
    await edit(opened[0], "mine");
    await files.sweep();
    Object.assign(server.files.get("f1")!, { rev: 4, body: "v4" });
    await files.openLink(link("f1"));
    expect(opened[1]).toBe(opened[0]);
    expect(await readFile(opened[0], "utf8")).toBe("mine");
  });

  it("opens nothing between a sign-out and the next start", async () => {
    await files.reset();
    await files.openLink(link("f1"));
    expect(opened).toEqual([]);
    await files.start();
    await files.openLink(link("f1"));
    expect(opened).toHaveLength(1);
  });

  it("lists the folders with copies from a list it hasn't read yet", async () => {
    await files.openLink(link("f1"));
    files.stop();
    const first = folder;
    folder = path.join(dir, "Moved");
    files = make();
    expect(await files.folders()).toEqual([folder, first]);
  });

  it("lists the folders with copies another account kept here", async () => {
    await mkdir(path.join(dir, "records"), { recursive: true });
    const elsewhere = path.join(dir, "Elsewhere");
    await writeFile(
      path.join(dir, "records", "them.json"),
      JSON.stringify([{ path: path.join(elsewhere, "notes.txt") }]),
    );
    expect(await files.folders()).toEqual([folder, elsewhere]);
  });

  it("fails to list the folders with copies while the list can't be read", async () => {
    await mkdir(path.join(dir, "records", "me.json"), { recursive: true });
    await expect(files.folders()).rejects.toThrow();
  });

  it("leaves an unreadable records file alone", async () => {
    // A folder where the file should be: reading it fails, but not as missing.
    await mkdir(path.join(dir, "records", "me.json"), { recursive: true });
    await files.start();
    await files.openLink(link("f1"));
    expect(notes).toEqual(["Couldn't open the file"]);
    expect((await files.info()).files).toBe(0);
    await files.reset();
    expect(await readdir(path.join(dir, "records", "me.json"))).toEqual([]);
  });

  it("clears copies the server has and keeps unsent ones", async () => {
    server.files.set("f2", {
      ...server.files.get("f1")!,
      id: "f2",
      name: "b.txt",
    });
    await files.openLink(link("f1"));
    await files.openLink(link("f2"));
    server.setOffline(true);
    await edit(opened[1], "unsent");
    const info = await files.clear();
    expect(info).toMatchObject({ files: 1, unsent: 1 });
    expect(await readdir(path.join(dir, "Open files"))).toEqual(["b.txt"]);
  });

  it("keeps unsent saves through a sign-out, for the same account only", async () => {
    await files.openLink(link("f1"));
    server.setOffline(true);
    await edit(opened[0], "unsent");
    await files.reset();
    expect(notes).toContain("Some opened files weren't saved to Staaash");
    server.setOffline(false);

    account = "someone else";
    files = make();
    await files.start();
    expect(server.files.get("f1")).toMatchObject({ body: "v3", rev: 3 });

    files.stop();
    account = "me";
    files = make();
    await files.start();
    expect(server.files.get("f1")).toMatchObject({ body: "unsent", rev: 4 });
  });

  it("sends saves made while the app was closed", async () => {
    await files.openLink(link("f1"));
    files.stop();
    await edit(opened[0], "offline edit");
    files = make();
    await files.start();
    expect(server.files.get("f1")).toMatchObject({
      body: "offline edit",
      rev: 4,
    });
  });
});
