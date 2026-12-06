import { describe, expect, it } from "vite-plus/test";

import {
  EDIT_MAX_BYTES,
  canEditText,
  parseCsv,
  readEditableText,
  revisionOf,
} from "@/src/text-editing";

const bytes = (text: string) => new TextEncoder().encode(text);
const BOM = String.fromCharCode(0xfeff);

describe("readEditableText", () => {
  it("keeps a byte order mark so a save writes it back", () => {
    const read = readEditableText(bytes(`${BOM}hello\n`));
    expect(read).toEqual({ text: `${BOM}hello\n` });
  });

  it("opens files with one kind of line break", () => {
    expect(readEditableText(bytes("a\r\nb\r\n"))).toEqual({
      text: "a\r\nb\r\n",
    });
    expect(readEditableText(bytes("a\nb"))).toEqual({ text: "a\nb" });
  });

  it("refuses mixed line breaks, which a save would rewrite", () => {
    expect(readEditableText(bytes("a\r\nb\nc"))).toHaveProperty("reason");
    expect(readEditableText(bytes("a\rb\nc"))).toHaveProperty("reason");
    expect(readEditableText(bytes("a\r\nb\rc"))).toHaveProperty("reason");
  });

  it("refuses bytes that are not UTF-8", () => {
    expect(readEditableText(new Uint8Array([0x61, 0xff, 0x62]))).toHaveProperty(
      "reason",
    );
  });

  it("refuses files over the editing limit", () => {
    expect(readEditableText(new Uint8Array(EDIT_MAX_BYTES + 1))).toHaveProperty(
      "reason",
    );
  });
});

describe("revisionOf", () => {
  it("reads the revision from a private content ETag", () => {
    expect(revisionOf('"12"')).toBe(12);
    expect(revisionOf('W/"12"')).toBeNull();
    expect(revisionOf(null)).toBeNull();
  });
});

describe("canEditText", () => {
  it("allows text files under the limit that are not mid-change", () => {
    expect(canEditText({ viewerKind: "text", sizeBytes: 10 })).toBe(true);
    expect(canEditText({ viewerKind: "image", sizeBytes: 10 })).toBe(false);
    expect(
      canEditText({ viewerKind: "text", sizeBytes: EDIT_MAX_BYTES + 1 }),
    ).toBe(false);
    expect(
      canEditText({ viewerKind: "text", sizeBytes: 10, storageMutation: {} }),
    ).toBe(false);
  });
});

describe("parseCsv", () => {
  it("reads quoted fields with separators, quotes and line breaks", () => {
    const text = 'name,note\r\n"Smith, J","said ""hi""\nthen left"\r\nAda,\n';
    expect(parseCsv(text, "a.csv", 100)).toEqual({
      rows: [
        ["name", "note"],
        ["Smith, J", 'said "hi"\nthen left'],
        ["Ada", ""],
      ],
      truncated: false,
    });
  });

  it("uses semicolons when the first line has more of them", () => {
    expect(parseCsv("a;b,c;d\n1;2", "a.csv", 10).rows).toEqual([
      ["a", "b,c", "d"],
      ["1", "2"],
    ]);
  });

  it("reads a quote inside a field as text when picking a separator", () => {
    expect(parseCsv('size;note\n5" wide;ok', "a.csv", 10).rows).toEqual([
      ["size", "note"],
      ['5" wide', "ok"],
    ]);
    expect(parseCsv('a 5" b;c;d,e\n1;2;3', "a.csv", 10).rows[0]).toEqual([
      'a 5" b',
      "c",
      "d,e",
    ]);
    expect(parseCsv('size;5," wide;note\n1;2;3', "a.csv", 10).rows[0]).toEqual([
      "size",
      '5," wide',
      "note",
    ]);
  });

  it("ignores separators inside quotes when picking one", () => {
    expect(parseCsv('"a;b;c",d\n1,2', "a.csv", 10).rows).toEqual([
      ["a;b;c", "d"],
      ["1", "2"],
    ]);
  });

  it("uses tabs for .tsv and skips a byte order mark", () => {
    expect(parseCsv(`${BOM}a\tb\n1\t2`, "a.TSV", 10).rows).toEqual([
      ["a", "b"],
      ["1", "2"],
    ]);
  });

  it("stops at the row limit and says more rows exist", () => {
    expect(parseCsv("a\nb\nc\n", "a.csv", 2)).toEqual({
      rows: [["a"], ["b"]],
      truncated: true,
    });
    expect(parseCsv("a\nb\n", "a.csv", 2).truncated).toBe(false);
  });
});
