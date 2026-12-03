import { describe, expect, it } from "vite-plus/test";

import {
  buildSafeRenamedFileName,
  hideLockedPaths,
  maxFilesystemComponentBytes,
} from "../src/file-names.js";

describe("buildSafeRenamedFileName", () => {
  it("generates keep-both filenames with numeric suffixes", () => {
    expect(
      buildSafeRenamedFileName("photo.jpg", ["photo.jpg", "photo (1).jpg"]),
    ).toBe("photo (2).jpg");
  });

  it("skips names that differ only in letter case", () => {
    expect(
      buildSafeRenamedFileName("photo.jpg", ["Photo.JPG", "PHOTO (1).jpg"]),
    ).toBe("photo (2).jpg");
  });

  it("trims the base name so a safe-rename suffix still fits 255 bytes", () => {
    const original = `${"a".repeat(249)}.txt`;
    const renamed = buildSafeRenamedFileName(original, [original]);

    expect(Buffer.byteLength(original)).toBe(253);
    expect(Buffer.byteLength(renamed)).toBe(255);
    expect(renamed).toBe(`${"a".repeat(247)} (1).txt`);
  });

  it("never splits a multibyte character when trimming", () => {
    const original = `${"東".repeat(84)}.txt`;
    const renamed = buildSafeRenamedFileName(original, [original]);

    expect(Buffer.byteLength(renamed)).toBeLessThanOrEqual(255);
    expect(renamed).toMatch(/^東+ \(1\)\.txt$/);
  });

  it("still fits on disk when the extension is very long", () => {
    const name = `a.${"x".repeat(253)}`;
    const renamed = buildSafeRenamedFileName(name, [name]);
    expect(renamed).toContain(" (1)");
    expect(Buffer.byteLength(renamed)).toBeLessThanOrEqual(
      maxFilesystemComponentBytes,
    );
  });

  it("numbers a folder name at its end", () => {
    expect(
      buildSafeRenamedFileName("Taxes.2024", ["Taxes.2024"], {
        keepExtension: false,
      }),
    ).toBe("Taxes.2024 (1)");
  });
});

describe("hideLockedPaths", () => {
  it("hides every path inside Locked, quoted or not, and keeps the rest", () => {
    expect(
      hideLockedPaths(
        "ENOENT: no such file or directory, rename '/srv/files/s1/.staaash-locked/Tax return 2024.pdf' -> '/srv/files/s1/Inbox/a.txt'",
      ),
    ).toBe(
      "ENOENT: no such file or directory, rename 'Locked item' -> '/srv/files/s1/Inbox/a.txt'",
    );
    expect(hideLockedPaths("files/s1/.staaash-locked/Secret/plan.txt")).toBe(
      "Locked item",
    );
    expect(hideLockedPaths("FILE_NAME_CONFLICT")).toBe("FILE_NAME_CONFLICT");
  });
});
