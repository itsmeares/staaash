import { expect, it } from "vite-plus/test";

import {
  buildConflictCopyName,
  findNameProblem,
  isConflictCopyName,
} from "./file-names";

const now = new Date(2026, 11, 4, 10, 30);

it("knows the conflict copies a sync client names after a file", () => {
  for (const original of ["report.docx", "archive.tar.gz", ".bashrc", "a.b"]) {
    for (const attempt of [1, 2]) {
      const copy = buildConflictCopyName(original, "Aras (Mac)", now, attempt);
      expect(isConflictCopyName(copy, original)).toBe(true);
    }
  }
  // A Mac holds names in another Unicode form; the server keeps the upload's.
  expect(
    isConflictCopyName(
      buildConflictCopyName("Café.TXT", "Laptop", now).normalize("NFD"),
      "café.txt",
    ),
  ).toBe(true);
});

it.each([
  ["plain letters", `${"a".repeat(240)}.txt`],
  ["three-byte letters", `${"研".repeat(80)}.txt`],
  ["no extension", "a".repeat(255)],
  ["an extension that fills the name", `a.${"x".repeat(253)}`],
  ["an extension that leaves no room for a letter", `東.${"x".repeat(215)}`],
])("fits a conflict copy of a long name on disk: %s", (_case, original) => {
  for (const device of ["Laptop", "研究室のノート".repeat(11)]) {
    const [first, second] = [1, 2].map((attempt) =>
      buildConflictCopyName(original, device, now, attempt),
    );
    expect(first).not.toBe(second);
    for (const copy of [first!, second!]) {
      expect(findNameProblem(copy, true)).toBeNull();
      expect(copy).toMatch(/^[^ ]/);
      expect(copy).not.toContain("\uFFFD");
      expect(isConflictCopyName(copy, original)).toBe(true);
    }
  }
});

it("shortens only the part before the extension", () => {
  expect(buildConflictCopyName(`${"a".repeat(240)}.txt`, "Laptop", now)).toBe(
    `${"a".repeat(214)} (conflict, Laptop, 2026-12-04 10-30).txt`,
  );
});

it.each(["ガ".repeat(80), "a".repeat(240)])(
  "knows a shortened conflict copy in another Unicode form: %s",
  (stem) => {
    const original = `${stem}.txt`;
    const copy = buildConflictCopyName(
      original.normalize("NFD"),
      "Café".normalize("NFD"),
      now,
    );
    for (const form of ["NFC", "NFD"]) {
      expect(isConflictCopyName(copy.normalize(form), original)).toBe(true);
    }
  },
);

it("keeps the extension last whenever the whole name fits", () => {
  const extension = "x".repeat(214);
  const copy = buildConflictCopyName(`a.${extension}`, "Laptop", now);
  expect(copy).toBe(`a (conflict, Laptop, 2026-12-04 10-30).${extension}`);
  expect(isConflictCopyName(copy, `a.${extension}`)).toBe(true);
});

it("knows a conflict copy of a Greek name in capitals", () => {
  // A Σ lowercases to another letter at the end of a word.
  const original = "ΛΟΓΑΡΙΑΣΜΟΣ.pdf";
  const copy = buildConflictCopyName(original, "Laptop", now);
  expect(isConflictCopyName(copy, original)).toBe(true);
});

it("knows a conflict copy of a conflict copy", () => {
  const first = buildConflictCopyName("report.docx", "Laptop", now);
  const second = buildConflictCopyName(first, "Mac", now);
  expect(isConflictCopyName(second, first)).toBe(true);
  expect(isConflictCopyName(second, "report.docx")).toBe(false);
});

it("refuses names that are not a conflict copy of the file", () => {
  const copy = buildConflictCopyName("report.docx", "Laptop", now);
  expect(isConflictCopyName(copy, "other.docx")).toBe(false);
  expect(isConflictCopyName(copy, "report.pdf")).toBe(false);
  expect(isConflictCopyName("budget.xlsx", "report.docx")).toBe(false);
  expect(isConflictCopyName(`${copy} (1)`, "report.docx")).toBe(false);
  // Only a name too long to keep whole may be shortened.
  expect(isConflictCopyName(copy, "report card.docx")).toBe(false);
  // Regex characters in a name match only themselves.
  expect(
    isConflictCopyName(
      buildConflictCopyName("a+b.txt", "Laptop", now),
      "aab.txt",
    ),
  ).toBe(false);
});

it.each([
  ["a:b.txt", "invalidCharacter"],
  ["what next?.md", "invalidCharacter"],
  ["notes.", "trailingSpaceOrDot"],
  ["notes ", "trailingSpaceOrDot"],
  ["aux.js", "reserved"],
  ["CON", "reserved"],
])(
  "keeps %j only where the disk holds more than Windows names",
  (name, problem) => {
    expect(findNameProblem(name, true)).toBe(problem);
    expect(findNameProblem(name, false)).toBeNull();
  },
);

it.each([
  ["", "required"],
  ["a/b", "invalidCharacter"],
  ["back\\slash", "invalidCharacter"],
  ["a\u0000b", "invalidCharacter"],
  [".", "reserved"],
  ["..", "reserved"],
  [".Staaash-Locked", "reserved"],
  ["x".repeat(256), "tooLong"],
])("refuses %j on every disk", (name, problem) => {
  expect(findNameProblem(name, false)).toBe(problem);
});
