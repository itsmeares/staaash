import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { createReadStream } from "node:fs";
import { Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { mkdtemp, open, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vite-plus/test";

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return { ...actual, createReadStream: vi.fn(actual.createReadStream) };
});
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return { ...actual, open: vi.fn(actual.open) };
});

import { createZipArchiveStream } from "./zip.js";

const compressionMethod = async (filePath: string) => {
  const stream = await createZipArchiveStream([
    { filePath, archivePath: "file" },
  ]);
  const chunks = [];
  for await (const chunk of stream) chunks.push(chunk);
  return Buffer.concat(chunks).readUInt16LE(8);
};

describe("ZIP compression", () => {
  let root: string;
  beforeEach(async () => {
    vi.clearAllMocks();
    root = await mkdtemp(path.join(os.tmpdir(), "staaash-compression-"));
  });
  afterEach(async () => {
    vi.mocked(open).mockReset();
    const actual =
      await vi.importActual<typeof import("node:fs/promises")>(
        "node:fs/promises",
      );
    vi.mocked(open).mockImplementation(actual.open);
    await rm(root, { recursive: true, force: true });
  });

  it.each([0, 15, 65535])(
    "compresses small files without sampling at %i bytes",
    async (size) => {
      const file = path.join(root, "small.bin");
      await writeFile(file, randomBytes(size));
      expect(await compressionMethod(file)).toBe(8);
    },
  );

  it.each([65536, 262144])(
    "stores incompressible bytes despite a text extension at %i bytes",
    async (size) => {
      const file = path.join(root, "random.txt");
      await writeFile(file, randomBytes(size));
      expect(await compressionMethod(file)).toBe(0);
    },
  );

  it("compresses text despite a media extension", async () => {
    const file = path.join(root, "document.jpg");
    await writeFile(file, "generated document text\n".repeat(10000));
    expect(await compressionMethod(file)).toBe(8);
  });

  it.each([0, 98304, 196608])(
    "keeps compression when the sample at %i can shrink",
    async (offset) => {
      const bytes = randomBytes(262144);
      bytes.fill(0, offset, offset + 65536);
      const file = path.join(root, "mixed.bin");
      await writeFile(file, bytes);
      expect(await compressionMethod(file)).toBe(8);
    },
  );

  it("compresses files with noise at the start, middle, and end", async () => {
    const bytes = Buffer.alloc(2 * 1024 * 1024);
    const lastOffset = bytes.length - 65536;
    for (const offset of [0, Math.floor(lastOffset / 2), lastOffset]) {
      randomBytes(65536).copy(bytes, offset);
    }
    const file = path.join(root, "mixed.bin");
    await writeFile(file, bytes);
    expect(await compressionMethod(file)).toBe(8);
  });

  it("archives a top-level name that looks like a Windows drive", async () => {
    const file = path.join(root, "source.txt");
    await writeFile(file, "kept");
    const stream = await createZipArchiveStream(
      [{ filePath: file, archivePath: "a:b.txt" }],
      ["c:d"],
    );
    const chunks = [];
    for await (const chunk of stream) chunks.push(chunk);
    const zip = Buffer.concat(chunks);
    expect(zip.includes("./a:b.txt")).toBe(true);
    expect(zip.includes("./c:d/")).toBe(true);
  });

  it("rejects an unreadable source instead of choosing a compression level", async () => {
    await expect(
      compressionMethod(path.join(root, "missing")),
    ).rejects.toMatchObject({ code: "ENOENT" });
  });

  it.each(["finish", "cancel", "fail"])(
    "streams the first file while a later sample waits, then %s",
    async (action) => {
      const first = path.join(root, "first.bin");
      const second = path.join(root, "second.bin");
      await writeFile(first, randomBytes(128 * 1024));
      await writeFile(second, randomBytes(128 * 1024));
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let sampling = false;
      const original = vi.mocked(open).getMockImplementation()!;
      const handles: Awaited<ReturnType<typeof open>>[] = [];
      vi.mocked(open).mockImplementation(async (...args) => {
        const handle = await original(...args);
        handles.push(handle);
        if (args[0] === second) {
          const read = handle.read.bind(handle);
          vi.spyOn(handle, "read").mockImplementation(async (...args) => {
            sampling = true;
            await gate;
            if (action === "fail") throw new Error("sample read failed");
            return Reflect.apply(read, handle, args) as ReturnType<typeof read>;
          });
        }
        return handle;
      });
      let received = 0;
      let output:
        | Awaited<ReturnType<typeof createZipArchiveStream>>
        | undefined;
      const download = createZipArchiveStream([
        { filePath: first, archivePath: "first.bin" },
        { filePath: second, archivePath: "second.bin" },
      ]).then(async (stream) => {
        output = stream;
        for await (const chunk of stream) received += chunk.length;
      });
      const completed = download.catch((error: unknown) => error);
      try {
        await vi.waitFor(() => expect(sampling).toBe(true));
        await vi.waitFor(() => expect(received).toBeGreaterThan(65536));
        if (action === "cancel") output!.destroy();
      } finally {
        release();
      }
      const error = await completed;
      if (action === "fail")
        expect(error).toMatchObject({ message: "sample read failed" });
      if (action === "finish") expect(error).toBeUndefined();
      await vi.waitFor(() =>
        expect(handles.every((handle) => handle.fd === -1)).toBe(true),
      );
      expect(createReadStream).toHaveBeenCalledTimes(
        action === "finish" ? 2 : 1,
      );
    },
  );
  it.each(["failed output", "cancelled download"])(
    "closes the source after a %s",
    async (reason) => {
      const filePath = path.join(root, "large.bin");
      await writeFile(filePath, randomBytes(2 * 1024 * 1024));
      const output = await createZipArchiveStream([
        { filePath, archivePath: "large.bin" },
      ]);
      await once(output, "readable");
      const source = vi.mocked(createReadStream).mock.results[0]!.value;
      const closed = once(source, "close");
      if (reason === "failed output") {
        const sink = new Writable({
          write(_chunk, _encoding, callback) {
            callback(new Error("disk full"));
          },
        });
        await expect(pipeline(output, sink)).rejects.toThrow("disk full");
      } else {
        output.destroy();
      }
      await closed;
      expect(source.closed).toBe(true);
    },
  );

  it("passes a source read failure to the archive consumer", async () => {
    const filePath = path.join(root, "source.txt");
    await writeFile(filePath, "source content");
    const original = vi.mocked(createReadStream).getMockImplementation()!;
    vi.mocked(createReadStream).mockImplementationOnce(() =>
      original(path.join(root, "missing")),
    );
    const output = await createZipArchiveStream([
      { filePath, archivePath: "source.txt" },
    ]);
    await expect(
      (async () => {
        for await (const chunk of output) {
          void chunk;
        }
      })(),
    ).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("does not open the next file when cancelled between entries", async () => {
    const filePath = path.join(root, "empty.txt");
    await writeFile(filePath, "");
    const output = await createZipArchiveStream([
      { filePath, archivePath: "first.txt" },
      { filePath, archivePath: "second.txt" },
    ]);
    const closed = once(output, "close");
    output.on("data", (chunk: Buffer) => {
      if (chunk.length >= 4 && chunk.readUInt32LE(0) === 0x08074b50)
        output.destroy();
    });
    await closed;
    expect(createReadStream).toHaveBeenCalledTimes(1);
  });
});
