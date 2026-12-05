import os from "node:os";
import path from "node:path";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  utimes,
  writeFile,
} from "node:fs/promises";

import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vite-plus/test";

const mocks = vi.hoisted(() => ({
  runProcess: vi.fn(),
  runFfprobe: vi.fn(),
  linkFails: false,
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...fs,
    link: (from: string, to: string) =>
      mocks.linkFails
        ? Promise.reject(
            Object.assign(new Error("no links"), { code: "EPERM" }),
          )
        : fs.link(from, to),
  };
});

vi.mock("./process.js", () => ({ runProcess: mocks.runProcess }));
vi.mock("./ffmpeg.js", () => ({ runFfprobe: mocks.runFfprobe }));

const { RawUnreadableError, removeStaleRawWorkFolders, withRawPicture } =
  await import("./raw.js");

const sourceBytes: string[] = [];

/** Fakes LibRaw: writes what the real tools write, where they write it. */
const fakeLibraw = ({
  cameraJpeg,
  decodes,
  killed = false,
  error = "Cannot open source.nef: Unsupported file format or not RAW file",
}: {
  cameraJpeg: { width: number; height: number } | "broken" | null;
  decodes: boolean;
  killed?: boolean;
  /** What dcraw_emu prints when it fails. */
  error?: string;
}) => {
  const sizes = new Map<string, { width: number; height: number }>();
  mocks.runProcess.mockImplementation(
    async (command: string, args: string[]) => {
      if (command === "simple_dcraw" && cameraJpeg) {
        const thumb = `${args[1]}.thumb.jpg`;
        await writeFile(thumb, "camera jpeg");
        if (cameraJpeg !== "broken") sizes.set(thumb, cameraJpeg);
      }
      if (command === "simple_dcraw" && args[1]) {
        sourceBytes.push(await readFile(args[1], "utf8"));
      }
      if (command === "dcraw_emu" && decodes) {
        await writeFile(args[4]!, "decoded tiff");
      }
      const ok = command === "simple_dcraw" ? Boolean(cameraJpeg) : decodes;
      return {
        // simple_dcraw exits 0 even when it fails.
        code: ok || command === "simple_dcraw" ? 0 : killed ? null : 2,
        stdout: Buffer.alloc(0),
        stderr: ok || command === "simple_dcraw" ? "" : error,
        cut: false,
      };
    },
  );
  mocks.runFfprobe.mockImplementation(async (picture: string) => {
    if (!sizes.has(picture) && !picture.endsWith(".tiff")) {
      throw new Error("ffprobe failed");
    }
    return {
      streams: [
        { codec_type: "video", codec_name: "mjpeg", ...sizes.get(picture) },
      ],
      format: {},
    };
  });
};

describe("reading a camera RAW photo", () => {
  let root = "";
  let tmpRoot = "";
  let original = "";
  const signal = new AbortController().signal;

  beforeEach(async () => {
    vi.clearAllMocks();
    mocks.linkFails = false;
    sourceBytes.length = 0;
    root = await mkdtemp(path.join(os.tmpdir(), "staaash-raw-"));
    tmpRoot = path.join(root, "tmp");
    original = path.join(root, "files", "owner-1", "DSC_0001.NEF");
    await mkdir(path.dirname(original), { recursive: true });
    await writeFile(original, "raw bytes");
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  const read = () =>
    withRawPicture(original, tmpRoot, signal, async (picture) => ({
      name: path.basename(picture),
      bytes: await readFile(picture, "utf8"),
    }));

  const expectOnlyTheOriginal = async () => {
    expect(await readdir(path.dirname(original))).toEqual(["DSC_0001.NEF"]);
    expect(await readFile(original, "utf8")).toBe("raw bytes");
    expect(await readdir(path.join(tmpRoot, "raw"))).toEqual([]);
  };

  it("uses the camera's JPEG when it is big enough", async () => {
    fakeLibraw({ cameraJpeg: { width: 6016, height: 4016 }, decodes: true });

    expect(await read()).toEqual({
      name: "source.nef.thumb.jpg",
      bytes: "camera jpeg",
    });
    expect(mocks.runProcess).toHaveBeenCalledTimes(1);
    const [, args] = mocks.runProcess.mock.calls[0]!;
    expect(path.dirname(args[1])).not.toBe(path.dirname(original));
    await expectOnlyTheOriginal();
  });

  it("decodes the sensor data at half size when the camera's JPEG is small", async () => {
    fakeLibraw({ cameraJpeg: { width: 964, height: 1280 }, decodes: true });

    expect(await read()).toEqual({
      name: "decoded.tiff",
      bytes: "decoded tiff",
    });
    expect(mocks.runProcess).toHaveBeenLastCalledWith(
      "dcraw_emu",
      expect.arrayContaining(["-h", "-T"]),
      expect.objectContaining({ signal }),
    );
    await expectOnlyTheOriginal();
  });

  it("keeps the small JPEG when decoding fails", async () => {
    fakeLibraw({ cameraJpeg: { width: 800, height: 600 }, decodes: false });

    expect((await read()).name).toBe("source.nef.thumb.jpg");
    await expectOnlyTheOriginal();
  });

  it("reads a copy on storage without hard links", async () => {
    mocks.linkFails = true;
    fakeLibraw({ cameraJpeg: { width: 6016, height: 4016 }, decodes: true });

    expect((await read()).name).toBe("source.nef.thumb.jpg");
    expect(sourceBytes).toEqual(["raw bytes"]);
    await expectOnlyTheOriginal();
  });

  it("stops a copy when its job is stopped", async () => {
    mocks.linkFails = true;
    fakeLibraw({ cameraJpeg: { width: 6016, height: 4016 }, decodes: true });
    const stopped = new AbortController();
    stopped.abort();

    await expect(
      withRawPicture(original, tmpRoot, stopped.signal, async () => "used"),
    ).rejects.toThrow();
    expect(mocks.runProcess).not.toHaveBeenCalled();
    await expectOnlyTheOriginal();
  });

  it("retries a killed decode instead of keeping the small JPEG", async () => {
    fakeLibraw({
      cameraJpeg: { width: 800, height: 600 },
      decodes: false,
      killed: true,
    });

    await expect(read()).rejects.toThrow("LibRaw stopped");
    await expectOnlyTheOriginal();
  });

  it("decodes the sensor data when the camera's JPEG is unreadable", async () => {
    fakeLibraw({ cameraJpeg: "broken", decodes: true });

    expect((await read()).name).toBe("decoded.tiff");
    await expectOnlyTheOriginal();
  });

  it("does not keep an unreadable camera JPEG when decoding fails", async () => {
    fakeLibraw({ cameraJpeg: "broken", decodes: false });

    await expect(read()).rejects.toBeInstanceOf(RawUnreadableError);
    await expectOnlyTheOriginal();
  });

  it("retries when LibRaw cannot write its picture", async () => {
    fakeLibraw({
      cameraJpeg: null,
      decodes: false,
      error: "Cannot write decoded.tiff: Unknown error code",
    });

    const failure = read();
    await expect(failure).rejects.toThrow("Cannot write");
    await expect(failure).rejects.not.toBeInstanceOf(RawUnreadableError);
    await expectOnlyTheOriginal();
  });

  it("fails once for a cut-off file instead of retrying", async () => {
    fakeLibraw({
      cameraJpeg: null,
      decodes: false,
      // What LibRaw 0.22 prints for a NEF cut off at 3 MB.
      error:
        "source.nef: Unexpected end of file\nCannot unpack source.nef: Input/output error",
    });

    await expect(read()).rejects.toBeInstanceOf(RawUnreadableError);
    await expectOnlyTheOriginal();
  });

  it("retries when the original could not be opened", async () => {
    fakeLibraw({
      cameraJpeg: null,
      decodes: false,
      error: "Cannot open source.nef: Input/output error",
    });

    await expect(read()).rejects.not.toBeInstanceOf(RawUnreadableError);
    await expectOnlyTheOriginal();
  });

  it("fails and cleans up when LibRaw cannot read the file", async () => {
    fakeLibraw({ cameraJpeg: null, decodes: false });

    await expect(read()).rejects.toBeInstanceOf(RawUnreadableError);
    await expectOnlyTheOriginal();
  });

  it("leaves a killed LibRaw to the job's retries", async () => {
    fakeLibraw({ cameraJpeg: null, decodes: false, killed: true });

    const failure = read();
    await expect(failure).rejects.toThrow("LibRaw stopped");
    await expect(failure).rejects.not.toBeInstanceOf(RawUnreadableError);
    await expectOnlyTheOriginal();
  });

  it("removes old folders a stopped worker left, not ones in use", async () => {
    const raw = path.join(tmpRoot, "raw");
    for (const name of ["read-old", "read-busy"]) {
      await mkdir(path.join(raw, name), { recursive: true });
      await writeFile(path.join(raw, name, "source.nef"), "x");
    }
    const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60_000);
    await utimes(path.join(raw, "read-old"), twoHoursAgo, twoHoursAgo);

    await removeStaleRawWorkFolders(tmpRoot, 60 * 60_000);

    expect(await readdir(raw)).toEqual(["read-busy"]);
    expect(await readFile(original, "utf8")).toBe("raw bytes");
  });

  it("does nothing before any RAW photo was read", async () => {
    await expect(
      removeStaleRawWorkFolders(tmpRoot, 60 * 60_000),
    ).resolves.toBeUndefined();
  });
});
