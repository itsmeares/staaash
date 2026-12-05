/**
 * The largest file the editor opens. Measured in Chromium with the viewer's
 * settings: typing stays at one frame up to 64 MB of normal text, but at
 * 16 MB getting the text ready to save already takes 0.8 s on a slow CPU,
 * and every save keeps a full older version.
 */
export const EDIT_MAX_BYTES = 16 * 1024 * 1024;

/** A listed file the editor can open: text, under the limit, not mid-change. */
export const canEditText = (item: {
  viewerKind?: string | null;
  sizeBytes?: number;
  storageMutation?: unknown;
}) =>
  item.viewerKind === "text" &&
  (item.sizeBytes ?? 0) <= EDIT_MAX_BYTES &&
  !item.storageMutation;

// Reading markdown slows down faster than it grows: 3 s at 256 KB, 24 s at 1 MB.
export const FORMATTED_MAX_BYTES = 256 * 1024;

export type EditableText = { text: string } | { reason: string };

/**
 * The file's text, or why saving it back could change bytes the person never
 * touched: bytes that are not UTF-8, or line breaks of more than one kind,
 * which the editor would turn into one.
 */
export function readEditableText(bytes: Uint8Array): EditableText {
  if (bytes.byteLength > EDIT_MAX_BYTES)
    return { reason: "Files over 16 MB can't be edited here." };
  let text: string;
  try {
    // A byte order mark stays in the text, so a save writes it back.
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
      bytes,
    );
  } catch {
    return {
      reason: "This file isn't plain UTF-8 text, so it can't be edited here.",
    };
  }
  const crlf = text.includes("\r\n");
  const lone = crlf ? /\r(?!\n)|(?<!\r)\n/.test(text) : text.includes("\r");
  if (lone)
    return {
      reason:
        "This file mixes kinds of line breaks, so it can't be edited here.",
    };
  return { text };
}

/** The storageRevision in a private content ETag, like `"12"`. */
export function revisionOf(etag: string | null) {
  const match = /^"(\d+)"$/.exec(etag ?? "");
  return match ? Number(match[1]) : null;
}

export const isMarkdownName = (name: string) =>
  /\.(md|markdown|mdown)$/i.test(name);

export const isCsvName = (name: string) => /\.(csv|tsv)$/i.test(name);

export type CsvTable = { rows: string[][]; truncated: boolean };

/**
 * A file whose first line has more semicolons than commas uses semicolons,
 * as spreadsheets in many countries save it.
 */
function separatorOf(text: string, name: string) {
  if (/\.tsv$/i.test(name)) return "\t";
  // Quoted fields don't count, and may hold line breaks of the first record.
  // As in readRow, only a quote that starts a field opens one.
  const counts = { ";": 0, ",": 0 };
  const start = text.charCodeAt(0) === 0xfeff ? 1 : 0;
  let at = start;
  while (at < text.length) {
    const char = text[at]!;
    if (char === "\n" || char === "\r") break;
    if (char === '"' && (at === start || text[at - 1]! in counts))
      at = readQuoted(text, at).end;
    else {
      if (char in counts) counts[char as keyof typeof counts]++;
      at++;
    }
  }
  return counts[";"] > counts[","] ? ";" : ",";
}

/** A quoted field read from its opening quote, and where it ends. */
function readQuoted(text: string, at: number) {
  let value = "";
  let from = at + 1;
  for (;;) {
    const quote = text.indexOf('"', from);
    if (quote < 0) return { value: value + text.slice(from), end: text.length };
    value += text.slice(from, quote);
    if (text[quote + 1] !== '"') return { value, end: quote + 1 };
    value += '"';
    from = quote + 2;
  }
}

/** One row read from `at`, and where the next row starts. */
function readRow(text: string, at: number, separator: string) {
  const row: string[] = [];
  let field = "";
  while (at < text.length) {
    const char = text[at]!;
    if (char === '"' && field === "") {
      ({ value: field, end: at } = readQuoted(text, at));
      continue;
    }
    at++;
    if (char === "\n" || char === "\r") {
      if (char === "\r" && text[at] === "\n") at++;
      break;
    }
    if (char === separator) {
      row.push(field);
      field = "";
    } else field += char;
  }
  row.push(field);
  return { row, end: at };
}

/**
 * Rows of a CSV or TSV file, read as RFC 4180: quoted fields can hold the
 * separator, doubled quotes, and line breaks.
 */
export function parseCsv(
  text: string,
  name: string,
  maxRows: number,
): CsvTable {
  const separator = separatorOf(text, name);
  const rows: string[][] = [];
  let at = text.charCodeAt(0) === 0xfeff ? 1 : 0;
  while (at < text.length) {
    if (rows.length === maxRows) return { rows, truncated: true };
    const read = readRow(text, at, separator);
    rows.push(read.row);
    at = read.end;
  }
  return { rows, truncated: false };
}
