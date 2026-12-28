import { execFile } from "node:child_process";
import { open } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

import { runProcess } from "./process.js";

const execFileAsync = promisify(execFile);

const FRAME_TIMEOUT_MS = 2 * 60_000;
const PROBE_TIMEOUT_MS = 60_000;

const PROBE_MAX_BYTES = 1024 * 1024;

/** Pictures FFmpeg tells apart only by their file name, with their decoders. */
const DECODER_BY_EXTENSION = new Map([
  [".pam", "pam"],
  [".tga", "targa"],
  [".wbmp", "wbmp"],
]);

/**
 * Runs FFmpeg or FFprobe on a stored file. The program gets the file already
 * open instead of its path, and may open no other input. `args` places the
 * input arguments it is given.
 */
export const runOnFile = async (
  command: "ffmpeg" | "ffprobe",
  inputPath: string,
  args: (input: string[]) => string[],
  options: {
    signal?: AbortSignal;
    timeoutMs?: number;
    maxOutputBytes?: number;
  } = {},
) => {
  const run = async (format: string[]) => {
    options.signal?.throwIfAborted();
    const file = await open(inputPath, "r");
    try {
      return await runProcess(
        command,
        args(["-protocol_whitelist", "fd", ...format, "-i", "fd:"]),
        { ...options, stdinFd: file.fd },
      );
    } finally {
      await file.close();
    }
  };
  const decoder = DECODER_BY_EXTENSION.get(
    path.extname(inputPath).toLowerCase(),
  );
  if (decoder) {
    const result = await run(["-f", "image2pipe", "-c:v", decoder]);
    if (result.code === 0) return result;
  }
  // The name can be wrong, so FFmpeg goes by the content.
  return run([]);
};

const FFMPEG_THREADS = ["-threads", "1", "-filter_threads", "1"];

const assertFfmpegSucceeded = ({ code }: { code: number | null }) => {
  if (code !== 0) throw new Error(`ffmpeg exited with code ${String(code)}.`);
};

const runFfmpegOnFile = async (
  inputPath: string,
  args: (input: string[]) => string[],
  signal?: AbortSignal,
  timeoutMs?: number,
) =>
  assertFfmpegSucceeded(
    await runOnFile(
      "ffmpeg",
      inputPath,
      (input) => ["-nostdin", ...FFMPEG_THREADS, ...args(input)],
      { signal, timeoutMs },
    ),
  );

type FfmpegHealth = {
  available: boolean;
  ffmpegVersion: string | null;
  ffprobeVersion: string | null;
  lastProbeError: string | null;
};

let _health: FfmpegHealth | null = null;

const parseVersionLine = (output: string): string | null => {
  const match = output.match(/version\s+(\S+)/);
  return match?.[1] ?? null;
};

export const detectFfmpeg = async (): Promise<FfmpegHealth> => {
  const [ffmpegResult, ffprobeResult] = await Promise.allSettled([
    execFileAsync("ffmpeg", ["-version"], {
      timeout: 10_000,
      killSignal: "SIGKILL",
    }),
    execFileAsync("ffprobe", ["-version"], {
      timeout: 10_000,
      killSignal: "SIGKILL",
    }),
  ]);

  const ffmpegOk = ffmpegResult.status === "fulfilled";
  const ffprobeOk = ffprobeResult.status === "fulfilled";

  const health: FfmpegHealth = {
    available: ffmpegOk && ffprobeOk,
    ffmpegVersion: ffmpegOk
      ? parseVersionLine(ffmpegResult.value.stdout)
      : null,
    ffprobeVersion: ffprobeOk
      ? parseVersionLine(ffprobeResult.value.stdout)
      : null,
    lastProbeError: !ffmpegOk
      ? String((ffmpegResult as PromiseRejectedResult).reason)
      : !ffprobeOk
        ? String((ffprobeResult as PromiseRejectedResult).reason)
        : null,
  };

  _health = health;
  return health;
};

export const getFfmpegHealth = (): FfmpegHealth =>
  _health ?? {
    available: false,
    ffmpegVersion: null,
    ffprobeVersion: null,
    lastProbeError: "FFmpeg detection has not been run yet.",
  };

type FfprobeStream = {
  codec_type: string;
  codec_name: string;
  width?: number;
  height?: number;
  pix_fmt?: string;
  tags?: { rotate?: string };
  side_data_list?: { rotation?: number }[];
};

type FfprobeFormat = {
  duration?: string;
};

type FfprobeResult = {
  streams: FfprobeStream[];
  format: FfprobeFormat;
  stream_groups?: { index: number; type: string }[];
};

/**
 * The index of a HEIC or AVIF photo's tile grid. FFmpeg joins the tiles in a
 * filter of its own, so a filter on that photo must start from the grid.
 */
export const findTileGrid = (probe: FfprobeResult | null) =>
  probe?.stream_groups?.find((group) => group.type === "Tile Grid")?.index ??
  null;

export const runFfprobe = async (
  inputPath: string,
  signal?: AbortSignal,
): Promise<FfprobeResult> => {
  const { code, cut, stdout } = await runOnFile(
    "ffprobe",
    inputPath,
    (input) => [
      "-v",
      "quiet",
      "-threads",
      "1",
      "-print_format",
      "json",
      "-show_streams",
      "-show_format",
      "-show_stream_groups",
      ...input,
    ],
    { signal, timeoutMs: PROBE_TIMEOUT_MS, maxOutputBytes: PROBE_MAX_BYTES },
  );
  if (cut) throw new Error("ffprobe wrote too much output.");
  if (code !== 0) throw new Error(`ffprobe exited with code ${String(code)}.`);
  return JSON.parse(stdout.toString("utf8")) as FfprobeResult;
};

const getDisplayedHeight = (video: FfprobeStream) => {
  const rotation =
    video.side_data_list?.find((data) => data.rotation !== undefined)
      ?.rotation ?? Number(video.tags?.rotate ?? 0);
  return Math.abs(rotation) % 180 === 90 ? video.width : video.height;
};

export const isStreamCopyCompatible = (
  probe: FfprobeResult,
  maxHeight: number,
): boolean => {
  const video = probe.streams.find((s) => s.codec_type === "video");
  const audio = probe.streams.find((s) => s.codec_type === "audio");
  if (!video || video.codec_name !== "h264") return false;
  // A 10-bit or 4:4:4 H.264 stream plays in few browsers, so it is converted.
  if (video.pix_fmt !== "yuv420p" && video.pix_fmt !== "yuvj420p") return false;
  if (audio && audio.codec_name !== "aac") return false;
  // Copying preserves rotation, so compare the displayed height with the cap.
  const height = getDisplayedHeight(video);
  return height !== undefined && height <= maxHeight;
};

export const runFfmpegStreamCopy = (
  inputPath: string,
  outputPath: string,
  signal?: AbortSignal,
): Promise<void> =>
  runFfmpegOnFile(
    inputPath,
    (input) => [
      "-y",
      ...input,
      "-map",
      "0:v:0",
      "-map",
      "0:a:0?",
      "-c",
      "copy",
      "-movflags",
      "+faststart",
      "-f",
      "mp4",
      outputPath,
    ],
    signal,
  );

export const runFfmpegTranscode = (
  inputPath: string,
  outputPath: string,
  maxHeight: number,
  crf: number,
  signal?: AbortSignal,
): Promise<void> =>
  runFfmpegOnFile(
    inputPath,
    (input) => [
      "-y",
      ...input,
      "-map",
      "0:v:0",
      "-map",
      "0:a:0?",
      "-vf",
      // 4:2:0 output needs an even height, and an odd one fails the copy.
      `scale=-2:min(ih\\,${maxHeight}):force_original_aspect_ratio=decrease:force_divisible_by=2`,
      "-c:v",
      "libx264",
      "-threads",
      "1",
      // Someone is often waiting to watch. Measured on a 15 s 1080p clip:
      // 19 s instead of 48 s, with the same look and a slightly smaller file.
      "-preset",
      "veryfast",
      "-crf",
      String(crf),
      // A 10-bit phone video would give a 10-bit copy, which Safari and most
      // phones cannot play.
      "-pix_fmt",
      "yuv420p",
      "-c:a",
      "aac",
      "-b:a",
      "160k",
      "-movflags",
      "+faststart",
      "-f",
      "mp4",
      outputPath,
    ],
    signal,
  );

const THUMBNAIL_SCALE = "scale=480:480:force_original_aspect_ratio=decrease";

const runFfmpegThumbnailFrame = (
  inputPath: string,
  outputPath: string,
  seekSeconds: number | null,
  signal?: AbortSignal,
  tileGrid: number | null = null,
): Promise<void> =>
  runFfmpegOnFile(
    inputPath,
    (input) => [
      "-y",
      ...(seekSeconds === null ? [] : ["-ss", String(seekSeconds)]),
      ...input,
      "-frames:v",
      "1",
      "-threads",
      "1",
      ...(tileGrid === null
        ? ["-vf", THUMBNAIL_SCALE]
        : ["-filter_complex", `[0:g:${tileGrid}]${THUMBNAIL_SCALE}`]),
      "-q:v",
      "4",
      "-f",
      "image2",
      outputPath,
    ],
    signal,
    FRAME_TIMEOUT_MS,
  );

/**
 * A full-size JPEG of a photo the browser cannot draw, for the viewer. FFmpeg
 * turns it upright from its EXIF orientation and drops the metadata.
 */
export const runFfmpegPhoto = (
  inputPath: string,
  outputPath: string,
  signal?: AbortSignal,
): Promise<void> =>
  runFfmpegOnFile(
    inputPath,
    (input) => [
      "-y",
      ...input,
      "-frames:v",
      "1",
      "-threads",
      "1",
      "-q:v",
      "2",
      "-f",
      "image2",
      outputPath,
    ],
    signal,
    FRAME_TIMEOUT_MS,
  );

/**
 * A 480px JPEG: the picture itself, a music file's album art, or a frame one
 * second into a video.
 */
export const runFfmpegThumbnail = async (
  inputPath: string,
  outputPath: string,
  isVideo: boolean,
  signal?: AbortSignal,
  tileGrid: number | null = null,
): Promise<void> => {
  if (!isVideo) {
    await runFfmpegThumbnailFrame(
      inputPath,
      outputPath,
      null,
      signal,
      tileGrid,
    );
    return;
  }
  try {
    await runFfmpegThumbnailFrame(inputPath, outputPath, 1, signal);
  } catch (error) {
    if (
      signal?.aborted ||
      (error instanceof Error && error.name === "TimeoutError")
    )
      throw error;
    // Videos shorter than a second have no frame there.
    await runFfmpegThumbnailFrame(inputPath, outputPath, 0, signal);
  }
};

/** Whether FFmpeg can decode `picture`, writing nothing to disk. */
export const canDecodePicture = async (
  picture: Uint8Array,
  signal?: AbortSignal,
) => {
  const { code } = await runProcess(
    "ffmpeg",
    [
      "-threads",
      "1",
      "-f",
      "image2pipe",
      "-i",
      "pipe:0",
      "-frames:v",
      "1",
      "-f",
      "null",
      "-",
    ],
    { signal, timeoutMs: FRAME_TIMEOUT_MS, input: picture },
  );
  // Killed from outside, it said nothing about the picture.
  if (code === null) throw new Error("ffmpeg was stopped.");
  return code === 0;
};

/**
 * The card thumbnail for a 3D print file: its picture centred on a plain
 * background, the way slicers show a print.
 */
export const runFfmpegCardPicture = async (
  picture: Uint8Array,
  outputPath: string,
  background: string,
  signal?: AbortSignal,
): Promise<void> =>
  assertFfmpegSucceeded(
    await runProcess(
      "ffmpeg",
      [
        ...FFMPEG_THREADS,
        "-y",
        "-f",
        "image2pipe",
        "-i",
        "pipe:0",
        "-filter_complex",
        `color=c=0x${background}:s=480x320[bg];[0:v]scale=448:300:force_original_aspect_ratio=decrease[fg];[bg][fg]overlay=(W-w)/2:(H-h)/2`,
        "-frames:v",
        "1",
        "-q:v",
        "4",
        "-f",
        "image2",
        outputPath,
      ],
      { signal, timeoutMs: FRAME_TIMEOUT_MS, input: picture },
    ),
  );
