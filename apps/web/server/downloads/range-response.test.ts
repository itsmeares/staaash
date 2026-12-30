import { createHash } from "node:crypto";
import { appendFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";

import { afterAll, describe, expect, it, vi } from "vite-plus/test";

import {
  nodeBodyStream,
  READ_AHEAD_BYTES,
} from "@/server/downloads/body-stream";
import { contentDisposition } from "@/server/downloads/content-disposition";
import { createRangeResponseFromPath } from "@/server/downloads/range-response";

const dir = await mkdtemp(path.join(os.tmpdir(), "staaash-range-"));
const filePath = path.join(dir, "big.bin");
await writeFile(filePath, Buffer.alloc(4 * 1024 * 1024, 7));

afterAll(() => rm(dir, { recursive: true, force: true }));

const download = (
  request: Request,
  {
    sizeBytes = 4 * 1024 * 1024,
    checksum,
  }: {
    sizeBytes?: number;
    checksum?: string;
  } = {},
) =>
  createRangeResponseFromPath(
    request,
    filePath,
    sizeBytes,
    "application/octet-stream",
    "big.bin",
    checksum,
  );
const realChecksum = createHash("sha256")
  .update(Buffer.alloc(4 * 1024 * 1024, 7))
  .digest("hex");

describe("file downloads", () => {
  it.each([
    ["text/javascript", "text/plain; charset=utf-8"],
    ["Application/X-JavaScript; charset=utf-8", "text/plain; charset=utf-8"],
    ["text/jscript", "text/plain; charset=utf-8"],
    ["application/json", "application/json"],
    ["", "application/octet-stream"],
  ])(
    "never labels stored bytes as runnable script: %s",
    async (stored, sent) => {
      const response = await createRangeResponseFromPath(
        new Request("http://localhost/x"),
        filePath,
        4 * 1024 * 1024,
        stored,
        "big.bin",
      );
      expect(response!.headers.get("content-type")).toBe(sent);
      await response!.body?.cancel();
    },
  );

  it("streams one range of the file", async () => {
    const response = await download(
      new Request("http://localhost/x", { headers: { range: "bytes=10-19" } }),
    );
    expect(response!.status).toBe(206);
    expect(Buffer.from(await response!.arrayBuffer())).toEqual(
      Buffer.alloc(10, 7),
    );
  });

  // A client that hangs up mid-download used to throw past every handler
  // and stop the whole server.
  it("survives a client that hangs up partway through", async () => {
    const controller = new AbortController();
    const response = await download(
      new Request("http://localhost/x", { signal: controller.signal }),
    );
    const reader = response!.body!.getReader();
    await reader.read();
    controller.abort();
    await reader.cancel();
    await new Promise((resolve) => setTimeout(resolve, 50));
    // A second download still works on the same process.
    const again = await download(new Request("http://localhost/x"));
    expect((await again!.arrayBuffer()).byteLength).toBe(4 * 1024 * 1024);
  });

  it("refuses fractional ranges instead of failing", async () => {
    for (const range of ["bytes=1.5-3", "bytes=1-3.5", "bytes=-2.5"]) {
      const response = await download(
        new Request("http://localhost/x", { headers: { range } }),
      );
      expect(response!.status, range).toBe(416);
    }
  });

  it("refuses the last bytes of an empty file", async () => {
    const empty = path.join(dir, "empty.bin");
    await writeFile(empty, "");
    const response = await createRangeResponseFromPath(
      new Request("http://localhost/x", { headers: { range: "bytes=-500" } }),
      empty,
      0,
      "application/octet-stream",
      "empty.bin",
    );
    expect(response!.status).toBe(416);
  });

  it("refuses a file whose size on disk is not the recorded size", async () => {
    for (const sizeBytes of [4 * 1024 * 1024 - 1, 4 * 1024 * 1024 + 1]) {
      await expect(
        download(new Request("http://localhost/x"), { sizeBytes }),
      ).resolves.toBeNull();
    }
  });

  it("sends the whole file when its checksum matches", async () => {
    const response = await download(new Request("http://localhost/x"), {
      checksum: realChecksum.toUpperCase(),
    });
    expect((await response!.arrayBuffer()).byteLength).toBe(4 * 1024 * 1024);
  });

  it("fails a whole download before its last bytes when the checksum differs", async () => {
    const response = await download(new Request("http://localhost/x"), {
      checksum: "0".repeat(64),
    });
    const reader = response!.body!.getReader();
    let received = 0;
    await expect(
      (async () => {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) return;
          received += value.byteLength;
        }
      })(),
    ).rejects.toThrow("checksum");
    expect(received).toBeLessThan(4 * 1024 * 1024);
  });

  it("never sends bytes past the recorded size when the file grows", async () => {
    const grown = path.join(dir, "grown.bin");
    await writeFile(grown, "abc");
    for (const checksum of [undefined, "0".repeat(64)]) {
      await writeFile(grown, "abc");
      const response = await createRangeResponseFromPath(
        new Request("http://localhost/x"),
        grown,
        3,
        "text/plain",
        "grown.bin",
        checksum,
      );
      await appendFile(grown, "more bytes");
      const body = response!.arrayBuffer();
      if (checksum) await expect(body).rejects.toThrow("checksum");
      else expect(Buffer.from(await body).toString()).toBe("abc");
    }
  });

  it("sends an empty file", async () => {
    const empty = path.join(dir, "empty.bin");
    await writeFile(empty, "");
    const response = await createRangeResponseFromPath(
      new Request("http://localhost/x"),
      empty,
      0,
      "text/plain",
      "empty.bin",
      createHash("sha256").digest("hex"),
    );
    expect((await response!.arrayBuffer()).byteLength).toBe(0);
  });

  it("serves a range without the whole-file checksum", async () => {
    const response = await download(
      new Request("http://localhost/x", { headers: { range: "bytes=0-0" } }),
      { checksum: "0".repeat(64) },
    );
    expect(response!.status).toBe(206);
    expect((await response!.arrayBuffer()).byteLength).toBe(1);
  });

  it("goes on with a broken download only when the bytes are still the same", async () => {
    const ranged = (ifRange: string) =>
      download(
        new Request("http://localhost/x", {
          headers: { range: "bytes=10-19", "if-range": ifRange },
        }),
        { checksum: realChecksum },
      );
    const first = await ranged('"other"');
    expect(first!.status).toBe(200);
    expect((await first!.arrayBuffer()).byteLength).toBe(4 * 1024 * 1024);
    const next = await ranged(first!.headers.get("etag")!);
    expect(next!.status).toBe(206);
    expect((await next!.arrayBuffer()).byteLength).toBe(10);
  });

  it("closes a download nobody reads, but not a slow one", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const source = () => {
        const readable = Readable.from([
          Buffer.alloc(READ_AHEAD_BYTES),
          Buffer.alloc(9),
        ]);
        const closed = vi.fn();
        const body = nodeBodyStream(
          readable,
          new AbortController().signal,
          closed,
        );
        return { body, closed, reader: body.getReader() };
      };
      const minutes = (count: number) =>
        vi.advanceTimersByTimeAsync(count * 60_000);
      const stalled = source();
      const slow = source();
      await minutes(6);
      expect(stalled.closed).not.toHaveBeenCalled();
      expect((await slow.reader.read()).value).toHaveLength(READ_AHEAD_BYTES);
      await minutes(6);
      expect(stalled.closed).toHaveBeenCalledOnce();
      await expect(stalled.reader.read()).rejects.toThrow("stopped being read");
      expect((await slow.reader.read()).value).toHaveLength(9);
      expect((await slow.reader.read()).done).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps an apostrophe in the downloaded name", () => {
    expect(contentDisposition("attachment", "O'Brien (1).txt")).toBe(
      "attachment; filename*=UTF-8''O%27Brien%20%281%29.txt",
    );
  });
});
