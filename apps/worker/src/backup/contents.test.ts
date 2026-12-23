import { createHash } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  utimes,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vite-plus/test";

import { bytesOnlyIn, folderMaker, openContents } from "./contents.js";

const sha256 = (text: string) =>
  createHash("sha256").update(text).digest("hex");
const signal = new AbortController().signal;
let root: string;
const at = (...parts: string[]) => path.join(root, ...parts);

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "staaash-backup-contents-"));
});
afterEach(() => rm(root, { recursive: true, force: true }));

// Windows names the first new folder in another form than it was asked for.
it("makes a folder with the ones above it and flushes them all", async () => {
  const folders = folderMaker();
  await folders.make(at("backup", "library", "2026", "Trip"));
  await folders.make(at("backup", "library", "2026"));
  await folders.flush();
});

it("stores a content once and gives it to every name that needs it", async () => {
  await writeFile(at("photo.jpg"), "photo");
  await utimes(at("photo.jpg"), 1000, 1000);
  const contents = await openContents(at("incoming"), new Map());

  const added = await contents.add(at("photo.jpg"), signal);
  expect(added).toEqual({ checksum: sha256("photo"), sizeBytes: 5 });
  await contents.linkTo(added.checksum, at("one.jpg"), signal);
  await contents.linkTo(added.checksum, at("two.jpg"), signal);

  const [one, two] = await Promise.all([
    stat(at("one.jpg")),
    stat(at("two.jpg")),
  ]);
  expect(one.ino).toBe(two.ino);
  expect(one.mtimeMs).toBe(1_000_000);
  expect(await readFile(at("two.jpg"), "utf8")).toBe("photo");
});

it("goes on from a stopped run and throws away a copy that was cut off", async () => {
  await mkdir(at("incoming"));
  await writeFile(at("incoming", sha256("done")), "done");
  await writeFile(at("incoming", "cut-off.part"), "hal");
  const contents = await openContents(at("incoming"), new Map());

  expect(contents.has(sha256("done"))).toBe(true);
  expect(await readdir(at("incoming"))).toEqual([sha256("done")]);
});

it("leaves nothing behind when a copy is stopped halfway", async () => {
  await writeFile(at("big"), Buffer.alloc(8 * 1024 * 1024));
  const contents = await openContents(at("incoming"), new Map());
  const stop = new AbortController();
  const copying = contents.add(at("big"), stop.signal);
  stop.abort();

  await expect(copying).rejects.toThrow();
  expect(await readdir(at("incoming"))).toEqual([]);
});

it("notices when a copy on the drive changed", async () => {
  await writeFile(at("old"), "rotten");
  const contents = await openContents(
    at("incoming"),
    new Map([[sha256("fresh"), at("old")]]),
  );
  expect(await contents.isIntact(sha256("fresh"), signal)).toBe(false);
});

it("counts only the space that deleting a backup gives back", async () => {
  await writeFile(at("shared"), "12345");
  await writeFile(at("single"), "123");
  const contents = await openContents(at("incoming"), new Map());
  const shared = await contents.add(at("shared"), signal);
  const single = await contents.add(at("single"), signal);
  await mkdir(at("a"));
  await mkdir(at("b"));
  await contents.linkTo(shared.checksum, at("a", "shared"), signal);
  await contents.linkTo(shared.checksum, at("b", "shared"), signal);
  await contents.linkTo(single.checksum, at("a", "single"), signal);
  await rm(at("incoming"), { recursive: true });

  expect(await bytesOnlyIn([at("a")])).toBe(3n);
  expect(await bytesOnlyIn([at("a"), at("b")])).toBe(8n);
});

it("does not call a copy damaged when the check is stopped", async () => {
  await writeFile(at("photo.jpg"), "photo");
  const contents = await openContents(at("incoming"), new Map());
  const { checksum } = await contents.add(at("photo.jpg"), signal);
  expect(await contents.isIntact(checksum, signal)).toBe(true);
  const stopped = AbortSignal.abort(new Error("stopped"));
  await expect(contents.isIntact(checksum, stopped)).rejects.toThrow("stopped");
});
