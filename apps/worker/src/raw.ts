import path from "node:path";
import { createReadStream, createWriteStream } from "node:fs";
import { pipeline } from "node:stream/promises";
import { link, mkdir, mkdtemp, readdir, rm, stat } from "node:fs/promises";

import { runFfprobe } from "./ffmpeg.js";
import { runProcess } from "./process.js";

const RAW_TIMEOUT_MS = 2 * 60_000;
/**
 * A camera JPEG narrower than this is too soft for the viewer, so the sensor
 * data is decoded at half size instead. Immich uses the same preview size.
 */
const MIN_CAMERA_JPEG_EDGE = 1440;

let librawVersion: string | null = null;

/** Finds LibRaw's tools. Without them RAW photos keep only their download. */
export const detectLibraw = async () => {
  try {
    // With no file, simple_dcraw prints its usage, which names the version.
    const { stdout, stderr } = await runProcess("simple_dcraw", [], {
      timeoutMs: 10_000,
      maxOutputBytes: 64 * 1024,
    });
    await runProcess("dcraw_emu", [], { timeoutMs: 10_000 });
    librawVersion =
      /LibRaw (\d+\.\d+\.\d+)/.exec(`${stdout.toString()}\n${stderr}`)?.[1] ??
      "";
  } catch {
    librawVersion = null;
  }
  return librawVersion;
};

export const getLibrawVersion = () => librawVersion;

/** LibRaw ran to the end and cannot read this file, so a retry cannot help. */
export class RawUnreadableError extends Error {}

/** LibRaw was killed, for example for memory, so the job tries again. */
class RawStoppedError extends Error {
  constructor() {
    super("LibRaw stopped before it finished reading this file.");
  }
}

const rawRoot = (tmpRoot: string) => path.resolve(tmpRoot, "raw");

/**
 * Each folder holds a link to or copy of an original, which keeps its bytes on
 * disk even after the photo is purged. A worker that died mid-read left its
 * folder behind. Only old folders go: another worker may be reading the rest.
 */
export const removeStaleRawWorkFolders = async (
  tmpRoot: string,
  olderThanMs: number,
  now = Date.now(),
) => {
  const root = rawRoot(tmpRoot);
  const names = await readdir(root).catch(() => []);
  await Promise.all(
    names.map(async (name) => {
      const folder = path.join(root, name);
      const changed = await stat(folder).then(
        (info) => info.mtimeMs,
        () => now,
      );
      if (now - changed > olderThanMs) {
        await rm(folder, { recursive: true, force: true });
      }
    }),
  );
};

const longEdge = async (picture: string, signal: AbortSignal) => {
  const probe = await runFfprobe(picture, signal);
  const video = probe.streams.find((stream) => stream.codec_type === "video");
  return Math.max(video?.width ?? 0, video?.height ?? 0);
};

/**
 * The exit code, or null when the tool was killed, for example for memory,
 * and what it printed. simple_dcraw exits 0 even when it fails.
 */
const libraw = (command: string, args: string[], signal: AbortSignal) =>
  runProcess(command, args, { signal, timeoutMs: RAW_TIMEOUT_MS });

/**
 * LibRaw's words when the file's bytes are the problem: a format it can't
 * read, or a cut-off or corrupt file. A failed write ("Cannot write"), a
 * missing file or memory exit with the same code, so they stay retryable.
 */
const UNREADABLE_RAW =
  /Unsupported file format|Unexpected end of file|Corrupted data|data corrupted/;

/**
 * Runs `use` with a picture FFmpeg can read for a camera RAW file: the JPEG
 * the camera stored in it, or a half-size decode of the sensor data when that
 * JPEG is missing or small. LibRaw writes beside the file it reads, so it
 * reads a hard link in a folder of its own under tmp, never the original's
 * folder. A hard link needs no copy and no Windows symlink right, and tmp is
 * on the same disk as the files. Storage without hard links gets a copy. The
 * folder is removed afterwards.
 */
export const withRawPicture = async <T>(
  inputPath: string,
  tmpRoot: string,
  signal: AbortSignal,
  use: (picture: string) => Promise<T>,
): Promise<T> => {
  await mkdir(rawRoot(tmpRoot), { recursive: true });
  const folder = await mkdtemp(path.join(rawRoot(tmpRoot), "read-"));
  try {
    const source = path.join(
      folder,
      `source${path.extname(inputPath).toLowerCase()}`,
    );
    await link(inputPath, source).catch(() =>
      // The copy stops with its job, so no folder outlives the job's limit.
      pipeline(createReadStream(inputPath), createWriteStream(source), {
        signal,
      }),
    );

    // LibRaw names it source.<ext>.thumb.jpg, or .ppm for a bitmap thumbnail.
    const extracted = await libraw("simple_dcraw", ["-e", source], signal);
    if (extracted.code === null) throw new RawStoppedError();
    const thumbName = (await readdir(folder)).find((name) =>
      name.startsWith(`${path.basename(source)}.thumb.`),
    );
    const thumb = thumbName ? path.join(folder, thumbName) : null;
    // A camera JPEG FFmpeg cannot read is skipped; the sensor data may decode.
    const cameraEdge = thumb
      ? await longEdge(thumb, signal).catch(() => {
          signal.throwIfAborted();
          return 0;
        })
      : 0;
    const cameraJpeg = cameraEdge > 0 ? thumb : null;
    if (cameraJpeg && cameraEdge >= MIN_CAMERA_JPEG_EDGE) {
      return await use(cameraJpeg);
    }

    const decoded = path.join(folder, "decoded.tiff");
    // -h half size, -w the camera's white balance, -T a TIFF, -Z the output.
    const decodedRun = await libraw(
      "dcraw_emu",
      ["-h", "-w", "-T", "-Z", decoded, source],
      signal,
    );
    if (decodedRun.code === null) throw new RawStoppedError();
    if (decodedRun.code === 0) return await use(decoded);
    if (cameraJpeg) return await use(cameraJpeg);
    if (UNREADABLE_RAW.test(decodedRun.stderr)) {
      throw new RawUnreadableError(
        "LibRaw cannot read this RAW file. A newer LibRaw may support this camera.",
      );
    }
    throw new Error(`LibRaw failed: ${decodedRun.stderr.trim()}`);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
};
