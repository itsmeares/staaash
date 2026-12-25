import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import { Store, type BaseEntry } from "./store";

const entry = (rel: string, ino: string): BaseEntry => ({
  pairId: "p",
  rel,
  type: "file",
  remoteId: `r-${rel}`,
  rev: 1,
  checksum: "c",
  size: 3,
  mtimeMs: 1000.5,
  ino,
});

let dir: string;
let file: string;

beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), "staaash-store-"));
  file = path.join(dir, "sync.db");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

it("remembers opened files over two restores before they went up", () => {
  const store = new Store(file);
  store.setMeta("restored:p", "1");
  store.forgetBaseAfterRestore("p", ["a"]);
  store.setMeta("restored:p", "1");
  store.forgetBaseAfterRestore("p", ["b"]);
  expect(store.leftOpen("p")).toEqual(["a", "b"]);
  store.close();
});

describe("file ids in the store", () => {
  it("keeps ids of any size exactly, across a restart and a move", () => {
    const ids = [
      "9007199254740993",
      "17293822569102704931",
      "-1152921504606846685",
    ];
    const store = new Store(file);
    ids.forEach((ino, index) => store.putBase(entry(`dir/${index}`, ino)));
    store.moveBaseTree("p", "dir", "moved");
    store.close();

    const reopened = new Store(file);
    const saved = reopened.baseEntries("p");
    reopened.close();
    expect(saved.map((row) => row.rel).sort()).toEqual([
      "moved/0",
      "moved/1",
      "moved/2",
    ]);
    expect(saved.map((row) => row.ino).sort()).toEqual([...ids].sort());
  });

  it("changes nothing the second time it opens", () => {
    new Store(file).close();
    const store = new Store(file);
    store.putBase(entry("a", "9007199254740993"));
    store.close();
    const again = new Store(file);
    expect(again.baseEntries("p")[0]?.ino).toBe("9007199254740993");
    again.close();
  });
});
