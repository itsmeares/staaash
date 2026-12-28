import { EventEmitter } from "node:events";
import { fstatSync } from "node:fs";
import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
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

const createProcess = (code: number | null) => {
  const proc = new EventEmitter() as EventEmitter & { kill: () => void };
  proc.kill = vi.fn();
  const originalOn = proc.on.bind(proc);
  proc.on = ((
    eventName: string | symbol,
    listener: (...args: unknown[]) => void,
  ) => {
    const result = originalOn(eventName, listener);
    if (eventName === "close") {
      setImmediate(() => listener(code));
    }
    return result;
  }) as typeof proc.on;
  return proc;
};

// The helpers open their input, so it has to exist. Nothing here decodes it.
const source = import.meta.filename;

describe("ffmpeg helpers", () => {
  afterEach(() => {
    vi.doUnmock("node:child_process");
    vi.resetModules();
  });

  it("retries a video thumbnail at the start when the 1s frame fails", async () => {
    const spawnMock = vi
      .fn()
      .mockReturnValueOnce(createProcess(1))
      .mockReturnValueOnce(createProcess(0));

    vi.doMock("node:child_process", () => ({
      execFile: vi.fn(),
      spawn: spawnMock,
    }));
    vi.resetModules();

    const { runFfmpegThumbnail } = await import("./ffmpeg.js");

    await expect(runFfmpegThumbnail(source, "thumb.jpg", true)).resolves.toBe(
      undefined,
    );

    expect(spawnMock).toHaveBeenCalledTimes(2);
    expect(spawnMock.mock.calls[0]?.[1]).toEqual(
      expect.arrayContaining(["-ss", "1"]),
    );
    expect(spawnMock.mock.calls[1]?.[1]).toEqual(
      expect.arrayContaining(["-ss", "0"]),
    );
  });

  it("tells a picture that won't decode from an FFmpeg that was killed", async () => {
    const spawnMock = vi
      .fn()
      .mockReturnValueOnce(createProcess(0))
      .mockReturnValueOnce(createProcess(1))
      .mockReturnValueOnce(createProcess(null));
    vi.doMock("node:child_process", () => ({
      execFile: vi.fn(),
      spawn: spawnMock,
    }));
    vi.resetModules();

    const { canDecodePicture } = await import("./ffmpeg.js");
    const picture = new Uint8Array([1, 2, 3]);

    await expect(canDecodePicture(picture)).resolves.toBe(true);
    await expect(canDecodePicture(picture)).resolves.toBe(false);
    await expect(canDecodePicture(picture)).rejects.toThrow("stopped");
  });

  it("scales a tiled photo's thumbnail from its whole tile grid", async () => {
    const spawnMock = vi.fn().mockReturnValue(createProcess(0));
    vi.doMock("node:child_process", () => ({
      execFile: vi.fn(),
      spawn: spawnMock,
    }));
    vi.resetModules();
    const { findTileGrid, runFfmpegThumbnail } = await import("./ffmpeg.js");
    const tileGrid = findTileGrid({
      streams: [],
      format: {},
      stream_groups: [{ index: 2, type: "Tile Grid" }],
    });

    await runFfmpegThumbnail(source, "thumb.jpg", false, undefined, tileGrid);

    const args = spawnMock.mock.calls[0]?.[1] as string[];
    expect(args[args.indexOf("-filter_complex") + 1]).toMatch(
      /^\[0:g:2\]scale=/,
    );
    expect(args).not.toContain("-vf");
  });

  it("stream copies only when the source fits the max height", async () => {
    const { isStreamCopyCompatible } = await import("./ffmpeg.js");
    const probe = (height?: number) => ({
      streams: [
        {
          codec_type: "video",
          codec_name: "h264",
          pix_fmt: "yuv420p",
          height,
        },
        { codec_type: "audio", codec_name: "aac" },
      ],
      format: {},
    });

    expect(isStreamCopyCompatible(probe(720), 1080)).toBe(true);
    expect(isStreamCopyCompatible(probe(720), 720)).toBe(true);
    expect(isStreamCopyCompatible(probe(720), 360)).toBe(false);
    expect(isStreamCopyCompatible(probe(undefined), 1080)).toBe(false);
  });

  it.each([
    ["yuv420p", true],
    ["yuvj420p", true],
    ["yuv420p10le", false],
    ["yuv444p", false],
    [undefined, false],
  ])("stream copies %s pixels: %s", async (pixFmt, copies) => {
    const { isStreamCopyCompatible } = await import("./ffmpeg.js");
    const probe = {
      streams: [
        {
          codec_type: "video",
          codec_name: "h264",
          pix_fmt: pixFmt,
          height: 720,
        },
      ],
      format: {},
    };

    expect(isStreamCopyCompatible(probe, 1080)).toBe(copies);
  });

  it.each([90, -90, 270, -270])(
    "checks displayed height for a source rotated %i degrees",
    async (rotation) => {
      const { isStreamCopyCompatible } = await import("./ffmpeg.js");
      for (const metadata of [
        { tags: { rotate: String(rotation) } },
        { side_data_list: [{}, { rotation }] },
      ]) {
        const probe = (width?: number, height = 720) => ({
          streams: [
            {
              codec_type: "video",
              codec_name: "h264",
              pix_fmt: "yuv420p",
              width,
              height,
              ...metadata,
            },
            { codec_type: "audio", codec_name: "aac" },
          ],
          format: {},
        });

        expect(isStreamCopyCompatible(probe(1920), 1080)).toBe(false);
        expect(isStreamCopyCompatible(probe(1080, 1920), 1080)).toBe(true);
        expect(isStreamCopyCompatible(probe(undefined), 1080)).toBe(false);
      }
    },
  );

  it.each([0, 180, -180])(
    "uses stored height for a source rotated %i degrees",
    async (rotation) => {
      const { isStreamCopyCompatible } = await import("./ffmpeg.js");
      const probe = {
        streams: [
          {
            codec_type: "video",
            codec_name: "h264",
            pix_fmt: "yuv420p",
            width: 1920,
            height: 720,
            tags: { rotate: "90" },
            side_data_list: [{ rotation }],
          },
        ],
        format: {},
      };

      expect(isStreamCopyCompatible(probe, 1080)).toBe(true);
      expect(isStreamCopyCompatible(probe, 360)).toBe(false);
    },
  );
});

describe("media child process lifetime", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.doUnmock("node:child_process");
    vi.resetModules();
  });

  const stalledProcess = async () => {
    const proc = Object.assign(new EventEmitter(), { kill: vi.fn() });
    let markStarted = () => {};
    const started = new Promise<void>((resolve) => (markStarted = resolve));
    const spawn = vi.fn(() => {
      markStarted();
      return proc;
    });
    vi.doMock("node:child_process", () => ({ execFile: vi.fn(), spawn }));
    vi.resetModules();
    const helpers = await import("./ffmpeg.js");
    return { proc, spawn, started, ...helpers };
  };

  it("kills a child that ignores cancellation and waits for it to exit", async () => {
    vi.useFakeTimers();
    const { proc, started, runFfmpegThumbnail } = await stalledProcess();
    const controller = new AbortController();
    const running = runFfmpegThumbnail(
      source,
      "thumb.jpg",
      false,
      controller.signal,
    );
    const result = expect(running).rejects.toMatchObject({
      name: "AbortError",
    });
    await started;
    controller.abort();
    expect(proc.kill).toHaveBeenCalledWith("SIGTERM");
    await vi.advanceTimersByTimeAsync(5000);
    expect(proc.kill).toHaveBeenCalledWith("SIGKILL");
    proc.emit("close", null);
    await result;
    expect(vi.getTimerCount()).toBe(0);
  });

  it("bounds a stuck frame capture without retrying the same input", async () => {
    vi.useFakeTimers();
    const { proc, spawn, started, runFfmpegThumbnail } = await stalledProcess();
    const result = expect(
      runFfmpegThumbnail(source, "thumb.jpg", true),
    ).rejects.toMatchObject({ name: "TimeoutError" });
    await started;
    await vi.advanceTimersByTimeAsync(120000);
    expect(proc.kill).toHaveBeenCalledWith("SIGTERM");
    await vi.advanceTimersByTimeAsync(5000);
    proc.emit("close", null);
    await result;
    expect(spawn).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not start a child after cancellation", async () => {
    const { spawn, runFfmpegThumbnail, runFfprobe } = await stalledProcess();
    const controller = new AbortController();
    controller.abort();
    await expect(
      runFfmpegThumbnail(source, "thumb.jpg", false, controller.signal),
    ).rejects.toMatchObject({ name: "AbortError" });
    await expect(runFfprobe(source, controller.signal)).rejects.toMatchObject({
      name: "AbortError",
    });
    expect(spawn).not.toHaveBeenCalled();
  });
});

describe("what FFmpeg may open", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), "staaash-ffmpeg-"));
  });
  afterEach(async () => {
    vi.doUnmock("node:child_process");
    vi.resetModules();
    await rm(dir, { recursive: true, force: true });
  });

  const load = async (exitCodes: number[] = []) => {
    const opened: number[] = [];
    const spawn = vi.fn(
      (
        _command: string,
        _args: string[],
        { stdio }: { stdio: (string | number)[] },
      ) => {
        opened.push(fstatSync(stdio[0] as number).ino);
        const proc = Object.assign(new EventEmitter(), {
          kill: vi.fn(),
          stdout: new EventEmitter(),
        });
        setImmediate(() => {
          proc.stdout.emit("data", Buffer.from("{}"));
          proc.emit("close", exitCodes.shift() ?? 0);
        });
        return proc;
      },
    );
    vi.doMock("node:child_process", () => ({ execFile: vi.fn(), spawn }));
    vi.resetModules();
    return { opened, spawn, ...(await import("./ffmpeg.js")) };
  };

  it("hands over the open file and allows no other", async () => {
    const input = path.join(dir, "clip.mp4");
    await writeFile(input, "clip");
    const media = await load();
    await media.runFfprobe(input);
    await media.runFfmpegStreamCopy(input, "out");
    await media.runFfmpegTranscode(input, "out", 1080, 22);
    await media.runFfmpegPhoto(input, "out");
    await media.runFfmpegThumbnail(input, "out", true);

    expect(media.spawn).toHaveBeenCalledTimes(5);
    for (const [, args] of media.spawn.mock.calls) {
      expect(args.join(" ")).toContain("-protocol_whitelist fd -i fd:");
      expect(args.join(" ")).not.toContain(input);
    }
    const { ino } = await stat(input);
    expect(media.opened).toEqual(Array(5).fill(ino));
  });

  it("names the decoder for pictures known only by their file name", async () => {
    const input = path.join(dir, "PHOTO.TGA");
    await writeFile(input, "picture");
    const media = await load();
    await media.runFfmpegThumbnail(input, "out", false);
    expect(media.spawn.mock.calls[0]![1].join(" ")).toContain(
      "-f image2pipe -c:v targa -i fd:",
    );
  });

  it("goes by the content when the file name is wrong", async () => {
    const input = path.join(dir, "photo.tga");
    await writeFile(input, "really a PNG");
    const media = await load([1, 0]);
    await media.runFfmpegThumbnail(input, "out", false);
    expect(media.spawn).toHaveBeenCalledTimes(2);
    const retry = media.spawn.mock.calls[1]![1].join(" ");
    expect(retry).toContain("-protocol_whitelist fd -i fd:");
    expect(retry).not.toContain("targa");
  });
});
