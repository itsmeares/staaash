import os from "node:os";
import path from "node:path";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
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
}));

vi.mock("./process.js", () => ({ runProcess: mocks.runProcess }));
vi.mock("./ffmpeg.js", () => ({ runFfprobe: mocks.runFfprobe }));

const { RawUnreadableError, removeRawWorkFolders, withRawPicture } =
  await import("./raw.js");

/** Fakes LibRaw: writes what the real tools write, where they write it. */
const fakeLibraw = ({
  cameraJpeg,
  decodes,
  killed = false,
}: {
  cameraJpeg: { width: number; height: number } | null;
  decodes: boolean;
  killed?: boolean;
}) => {
  const sizes = new Map<string, { width: number; height: number }>();
  mocks.runProcess.mockImplementation(
    async (command: string, args: string[]) => {
      if (command === "simple_dcraw" && cameraJpeg) {
        const thumb = `${args[1]}.thumb.jpg`;
        await writeFile(thumb, "camera jpeg");
        sizes.set(thumb, cameraJpeg);
      }
      if (command === "dcraw_emu" && decodes) {
        await writeFile(args[4]!, "decoded tiff");
      }
      const ok = command === "simple_dcraw" ? Boolean(cameraJpeg) : decodes;
      return {
        code: ok ? 0 : killed ? null : 1,
        stdout: Buffer.alloc(0),
        stderr: "",
        cut: false,
      };
    },
  );
  mocks.runFfprobe.mockImplementation(async (picture: string) => ({
    streams: [
      { codec_type: "video", codec_name: "mjpeg", ...sizes.get(picture) },
    ],
    format: {},
  }));
};

describe("reading a camera RAW photo", () => {
  let root = "";
  let tmpRoot = "";
  let original = "";
  const signal = new AbortController().signal;

  beforeEach(async () => {
    vi.clearAllMocks();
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

  it("removes folders a stopped worker left behind", async () => {
    await mkdir(path.join(tmpRoot, "raw", "read-old"), { recursive: true });
    await writeFile(path.join(tmpRoot, "raw", "read-old", "source.nef"), "x");

    await removeRawWorkFolders(tmpRoot);

    await expect(readdir(path.join(tmpRoot, "raw"))).rejects.toThrow();
    expect(await readFile(original, "utf8")).toBe("raw bytes");
  });
});
