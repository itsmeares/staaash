const bytes = (text: string) => new TextEncoder().encode(text);

const isAt = (data: Uint8Array, mark: Uint8Array, at: number) =>
  mark.every((byte, index) => data[at + index] === byte);

/** Where `mark`, which starts with a line break, is in the body. */
async function findMarks(body: Blob, mark: Uint8Array) {
  const found: number[] = [];
  const reader = body.stream().getReader();
  // The end of the last piece: a mark can start there and end in the next.
  let rest = new Uint8Array(0);
  let restAt = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return found;
    const piece = new Uint8Array(rest.length + value.length);
    piece.set(rest);
    piece.set(value, rest.length);
    const last = piece.length - mark.length;
    let at = piece.indexOf(mark[0]!);
    while (at !== -1 && at <= last) {
      if (isAt(piece, mark, at)) found.push(restAt + at);
      at = piece.indexOf(mark[0]!, at + 1);
    }
    const seen = Math.max(0, last + 1);
    rest = piece.slice(seen);
    restAt += seen;
  }
}

const HEADERS_MAX_BYTES = 16 * 1024;

/**
 * The files in a multipart form body. Each one points into the body, so a
 * large video is never held in memory. Forms carry no file dates, so they all
 * get `lastModified`.
 */
export async function readFormFiles(
  body: Blob,
  contentType: string,
  lastModified: number,
) {
  const boundary = /boundary="?([^";]+)/i.exec(contentType)?.[1];
  if (!boundary) return [];
  const mark = bytes(`\r\n--${boundary}`);
  // The first boundary has no line break before it.
  const marks = [-2, ...(await findMarks(body, mark))];
  const files: File[] = [];
  for (const [index, end] of marks.slice(1).entries()) {
    const start = marks[index]! + mark.length;
    const head = body.slice(start, Math.min(end, start + HEADERS_MAX_BYTES));
    const [headEnd] = await findMarks(head, bytes("\r\n\r\n"));
    if (headEnd === undefined) continue;
    const headers = await head.slice(0, headEnd).text();
    const name = /filename="([^"]*)"/i.exec(headers)?.[1];
    if (name === undefined) continue;
    const type = /^content-type:\s*(\S+)/im.exec(headers)?.[1] ?? "";
    files.push(
      new File(
        [body.slice(start + headEnd + 4, end)],
        // Browsers write a quote in a name this way.
        name.replaceAll("%22", '"') || "Shared file",
        { type, lastModified },
      ),
    );
  }
  return files;
}
