import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { rename } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import { sameStat, scanLocal, statLocal } from "./local";
import { serverNameReason } from "./names";

let root: string;

beforeEach(() => {
  root = mkdtempSync(path.join(os.tmpdir(), "staaash-local-"));
  mkdirSync(path.join(root, "docs"));
  writeFileSync(path.join(root, "docs", "a.txt"), "abc");
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("reading files from disk", () => {
  it("keeps the times a plain stat gives, so saved history still matches", async () => {
    const { entries } = await scanLocal(root, () => false);
    expect(entries).toHaveLength(2);
    for (const entry of entries) {
      const plain = lstatSync(path.join(root, entry.rel));
      expect(entry.mtimeMs).toBe(plain.mtimeMs);
      expect(entry.ino).toBe(
        String(lstatSync(path.join(root, entry.rel), { bigint: true }).ino),
      );
    }
  });

  // Windows can't hold these names, and links there need extra rights.
  it.skipIf(process.platform === "win32")(
    "leaves out links and names the server refuses, and says why",
    async () => {
      mkdirSync(path.join(root, "a:b"));
      writeFileSync(path.join(root, "a:b", "inner.txt"), "x");
      writeFileSync(path.join(root, "aux.js"), "x");
      symlinkSync(path.join(root, "docs"), path.join(root, "shortcut"));
      const scan = await scanLocal(
        root,
        () => false,
        () => false,
        (name) => serverNameReason(name, true),
      );
      expect(scan.entries.map((entry) => entry.rel).sort()).toEqual([
        "docs",
        "docs/a.txt",
      ]);
      const colon = process.platform === "darwin" ? "/" : ":";
      expect(
        scan.excluded
          .map(({ rel, reason, link }) => ({ rel, reason, link }))
          .sort((a, b) => a.rel.localeCompare(b.rel)),
      ).toEqual([
        {
          rel: "a:b",
          reason: `Server doesn't allow "${colon}"`,
          link: undefined,
        },
        {
          rel: "aux.js",
          reason: "Server reserves this name",
          link: undefined,
        },
        { rel: "shortcut", reason: "Link", link: true },
      ]);
    },
  );

  it("does not read inside a folder left out, and keeps its id", async () => {
    const scan = await scanLocal(
      root,
      () => false,
      (rel) => rel === "docs",
    );
    expect(scan.entries).toEqual([]);
    expect(scan.excluded).toEqual([
      {
        rel: "docs",
        seen: await statLocal(root, "docs"),
        reason: null,
      },
    ]);
  });

  it("follows a file through a rename by its id", async () => {
    const before = await statLocal(root, "docs/a.txt");
    await rename(path.join(root, "docs/a.txt"), path.join(root, "docs/b.txt"));
    const after = await statLocal(root, "docs/b.txt");
    expect(before && after && after.ino === before.ino).toBe(true);
  });

  it("keeps a folder's creation time through a rename and changes inside", async () => {
    const before = await statLocal(root, "docs");
    await rename(path.join(root, "docs"), path.join(root, "papers"));
    writeFileSync(path.join(root, "papers", "b.txt"), "new");
    const after = await statLocal(root, "papers");
    expect(before?.born).toMatch(/^\d+$/);
    expect(after?.born).toBe(before?.born);
  });
});

describe("sameStat", () => {
  const stat = { size: 3, mtimeMs: 1000, ino: "9007199254740993" };

  it("tells apart ids a number could not", () => {
    expect(sameStat(stat, { ...stat, ino: "9007199254740992" })).toBe(false);
  });

  it("does not treat an unknown id as a match", () => {
    expect(sameStat(stat, { ...stat, ino: "0" })).toBe(false);
  });
});
