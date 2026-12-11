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

it("refuses names that are not a conflict copy of the file", () => {
  const copy = buildConflictCopyName("report.docx", "Laptop", now);
  expect(isConflictCopyName(copy, "other.docx")).toBe(false);
  expect(isConflictCopyName(copy, "report.pdf")).toBe(false);
  expect(isConflictCopyName("budget.xlsx", "report.docx")).toBe(false);
  expect(isConflictCopyName(`${copy} (1)`, "report.docx")).toBe(false);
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
