import { resolveUploadMimeType } from "@staaash/config/media-types";
import { createHash, randomUUID } from "node:crypto";
import { copyFile, mkdir, rm, stat } from "node:fs/promises";
import path from "node:path";
import { constants, createWriteStream } from "node:fs";
import { finished, pipeline } from "node:stream/promises";
import { PassThrough, Readable } from "node:stream";
import Busboy from "@fastify/busboy";
import { z } from "zod";

import {
  hashFileWithStat,
  syncDirectory,
  syncFile,
} from "@staaash/db/storage-mutation-executor";

import { getSystemSettings } from "@/server/settings";
import { uploadSizeLimitError } from "@/server/uploads/admission";
import { normalizeFileName } from "@/server/files/storage-layout";
import { getStorageRoot, getTmpUploadPath } from "@/server/storage";
import {
  commitStagedUploadWithLock,
  replaceCommittedUploadWithLock,
} from "@/server/storage-mutations";

export type UploadConflictStrategy = "fail" | "safeRename" | "replace";

type UploadManifestItem = {
  clientKey: string;
  originalName: string;
  expectedChecksum?: string;
  conflictStrategy: UploadConflictStrategy;
  /** The modified time on the uploader's computer. */
  clientModifiedAt?: Date | null;
  /** With `replace`: apply only if the existing file is at this revision. */
  ifRevision?: number;
  /** With `replace`: apply only if the existing file has this id. */
  ifFileId?: string;
  /** This file's own retry key, so one file of a group can be retried alone. */
  idempotencyKey?: string;
};

/**
 * A file part the request wrote to staging as it arrived. Staging takes it
 * over and marks it `adopted`; whoever read the request removes the rest.
 */
type WrittenUpload = {
  name: string;
  type: string;
  size: number;
  uploadId: string;
  tmpPath: string;
  actualChecksum: string;
  adopted: boolean;
};

export type UploadRequestItem = UploadManifestItem & {
  file: File | WrittenUpload;
  /**
   * With `replace` and `ifFileId`: change that file or nothing. Without it a
   * file renamed or moved away meanwhile leaves its name free, and the upload
   * makes a new file there.
   */
  replaceOnly?: boolean;
  /** Stage by copying this stored file on the server instead of reading `file`. */
  copyOf?: string;
  /** With `replaceOnly`: the browser editor sitting this save comes from. */
  editSession?: string;
};

type StagedUploadFile = UploadManifestItem & {
  uploadId: string;
  tmpPath: string;
  mimeType: string;
  sizeBytes: number;
  actualChecksum: string;
  /** Lets the save step skip reading the staged file again. */
  fileStat?: string | null;
};

type UploadErrorCode =
  | "CHECKSUM_MISMATCH"
  | "COPY_SOURCE_MISMATCH"
  | "INVALID_UPLOAD_MANIFEST"
  | "UPLOAD_FILE_COUNT_MISMATCH"
  | "UPLOAD_TIMEOUT_EXCEEDED";

const uploadErrorStatuses: Record<UploadErrorCode, number> = {
  CHECKSUM_MISMATCH: 400,
  COPY_SOURCE_MISMATCH: 409,
  INVALID_UPLOAD_MANIFEST: 400,
  UPLOAD_FILE_COUNT_MISMATCH: 400,
  UPLOAD_TIMEOUT_EXCEEDED: 408,
};

const uploadErrorMessages: Record<UploadErrorCode, string> = {
  CHECKSUM_MISMATCH:
    "The uploaded file checksum did not match the expected SHA-256 value.",
  COPY_SOURCE_MISMATCH:
    "The original file no longer matches its saved checksum, so it was not copied.",
  INVALID_UPLOAD_MANIFEST: "The upload manifest is invalid.",
  UPLOAD_FILE_COUNT_MISMATCH:
    "The upload manifest does not match the submitted file count.",
  UPLOAD_TIMEOUT_EXCEEDED: "The upload exceeded the configured time budget.",
};

class UploadError extends Error {
  readonly code: UploadErrorCode;
  readonly status: number;

  constructor(code: UploadErrorCode, message = uploadErrorMessages[code]) {
    super(message);
    this.name = "UploadError";
    this.code = code;
    this.status = uploadErrorStatuses[code];
  }
}

const uploadManifestSchema = z
  .array(
    z.object({
      clientKey: z.string().trim().min(1),
      originalName: z.string().trim().min(1),
      expectedChecksum: z
        .string()
        .trim()
        .regex(/^[a-f0-9]{64}$/i)
        .optional(),
      conflictStrategy: z
        .enum(["fail", "safeRename", "replace"])
        .default("fail"),
      clientModifiedAt: z.coerce.date().nullable().optional(),
      ifRevision: z.number().int().min(0).optional(),
      ifFileId: z.string().min(1).optional(),
      idempotencyKey: z.string().trim().min(1).max(200).optional(),
    }),
  )
  .nonempty();

export const createUploadDeadline = async (startTime = Date.now()) => {
  const settings = await getSystemSettings();
  return startTime + settings.uploadTimeoutMinutes * 60 * 1000;
};

export const parseUploadManifest = (
  manifest: string | null | undefined,
): UploadManifestItem[] => {
  if (!manifest) {
    throw new UploadError("INVALID_UPLOAD_MANIFEST");
  }

  try {
    return uploadManifestSchema.parse(JSON.parse(manifest));
  } catch {
    throw new UploadError("INVALID_UPLOAD_MANIFEST");
  }
};

export const pairUploadRequestItems = (
  manifest: UploadManifestItem[],
  files: UploadRequestItem["file"][],
): UploadRequestItem[] => {
  if (manifest.length !== files.length) {
    throw new UploadError("UPLOAD_FILE_COUNT_MISMATCH");
  }

  return manifest.map((entry, index) => ({
    ...entry,
    file: files[index]!,
  }));
};

const ensureTmpRoot = async () => {
  await mkdir(path.join(getStorageRoot(), "tmp"), { recursive: true });
};

export const cleanupStagedUpload = async (tmpPath: string) => {
  await rm(tmpPath, {
    force: true,
  });
};

/**
 * Writes one upload into staging while hashing it, within the size limit and
 * the time left. Removes the partial file when it fails.
 */
const writeStagedUpload = async (
  open: () => Readable,
  deadline?: Date | number | null,
) => {
  const uploadId = randomUUID();
  const tmpPath = getTmpUploadPath(uploadId);
  const hash = createHash("sha256");
  let sizeBytes = 0;
  const settings = await getSystemSettings();
  const remainingBudgetMs =
    deadline == null
      ? settings.uploadTimeoutMinutes * 60 * 1000
      : Math.max(
          0,
          (deadline instanceof Date ? deadline.getTime() : deadline) -
            Date.now(),
        );

  await ensureTmpRoot();

  if (remainingBudgetMs <= 0) {
    throw new UploadError("UPLOAD_TIMEOUT_EXCEEDED");
  }

  // Opened after the settings read, so the limit at the start applies.
  const input = open();
  const output = createWriteStream(tmpPath, {
    flags: "wx",
  });
  const timeoutError = new UploadError("UPLOAD_TIMEOUT_EXCEEDED");
  const timeoutHandle = setTimeout(() => {
    input.destroy(timeoutError);
    output.destroy(timeoutError);
  }, remainingBudgetMs);

  input.on("data", (chunk) => {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);

    sizeBytes += buffer.length;

    if (BigInt(sizeBytes) > settings.maxUploadBytes) {
      const error = uploadSizeLimitError(settings.maxUploadBytes);
      input.destroy(error);
      output.destroy(error);
      return;
    }

    hash.update(buffer);
  });

  try {
    await pipeline(input, output);
  } catch (error) {
    await cleanupStagedUpload(tmpPath);
    throw error;
  } finally {
    clearTimeout(timeoutHandle);
  }

  return { uploadId, tmpPath, sizeBytes, actualChecksum: hash.digest("hex") };
};

// The journal treats a missing staged file as ambiguous, so it must be on
// disk, entry included, before a mutation can name it.
const keepStagedUpload = async <T extends { tmpPath: string }>(
  written: T & { actualChecksum: string },
  expectedChecksum: string | undefined,
) => {
  try {
    if (expectedChecksum && written.actualChecksum !== expectedChecksum) {
      throw new UploadError("CHECKSUM_MISMATCH");
    }
    await syncFile(written.tmpPath);
    await syncDirectory(path.dirname(written.tmpPath));
  } catch (error) {
    await cleanupStagedUpload(written.tmpPath);
    throw error;
  }
  return written;
};

export const stageUpload = async (
  {
    clientKey,
    originalName,
    expectedChecksum,
    conflictStrategy,
    clientModifiedAt,
    file,
    copyOf,
  }: UploadRequestItem,
  deadline?: Date | number | null,
): Promise<StagedUploadFile> => {
  normalizeFileName(originalName);
  const staged = {
    clientKey,
    originalName,
    expectedChecksum,
    conflictStrategy,
    clientModifiedAt,
    mimeType: resolveUploadMimeType(file.type, originalName),
  };
  if ("tmpPath" in file) {
    file.adopted = true;
    const { uploadId, tmpPath, size, actualChecksum } = file;
    return {
      ...staged,
      ...(await keepStagedUpload(
        { uploadId, tmpPath, sizeBytes: size, actualChecksum },
        expectedChecksum,
      )),
    };
  }
  if (copyOf) {
    await ensureTmpRoot();
    const uploadId = randomUUID();
    const tmpPath = getTmpUploadPath(uploadId);
    return {
      ...staged,
      uploadId,
      tmpPath,
      ...(await stageCopy(copyOf, tmpPath, expectedChecksum)),
    };
  }
  return {
    ...staged,
    ...(await keepStagedUpload(
      await writeStagedUpload(
        () => Readable.fromWeb(file.stream() as never),
        deadline,
      ),
      expectedChecksum,
    )),
  };
};

/**
 * Writes an incoming stream to staging. When the write fails, the rest of the
 * stream is still read and dropped, so the client gets the error instead of a
 * broken connection, and a multipart parser keeps going.
 */
const writeIncoming = (
  source: Readable,
  { name, type }: { name: string; type: string },
  deadline: number,
) => {
  const input = new PassThrough();
  // The writer attaches after an await and sees a stored error then.
  input.on("error", () => {});
  source.on("error", (error) => input.destroy(error));
  source.pipe(input);
  const written = writeStagedUpload(() => input, deadline).then(
    ({ sizeBytes, ...rest }): WrittenUpload => ({
      ...rest,
      name,
      type,
      size: sizeBytes,
      adopted: false,
    }),
    (error: unknown) => {
      source.unpipe(input);
      source.resume();
      throw error;
    },
  );
  return { input, written };
};

/** Writes a raw request body, one file, to staging as it arrives. */
export const readUploadBody = async (
  request: Request,
  file: { name: string; type: string },
): Promise<WrittenUpload> => {
  const deadline = await createUploadDeadline();
  // Created after the await: an error before writeIncoming listens would crash.
  const source = request.body
    ? Readable.fromWeb(request.body as never)
    : Readable.from([]);
  const { written } = writeIncoming(source, file, deadline);
  try {
    return await written;
  } catch (error) {
    await finished(source).catch(() => {});
    throw error;
  }
};

/** Removes the written files staging did not take over. */
export const releaseUnadoptedUploads = (files: WrittenUpload[]) =>
  Promise.all(
    files
      .filter((file) => !file.adopted)
      .map((file) => cleanupStagedUpload(file.tmpPath)),
  );

export class InvalidMultipartBodyError extends Error {}

/**
 * Reads a multipart upload and writes each `files` part to staging as it
 * arrives, so a request never sits in memory. Text fields keep their first
 * value. Reads the whole body even after a file fails, so the client gets
 * the error instead of a broken connection.
 */
export const readUploadForm = async (
  request: Request,
  deadline: number,
): Promise<{ fields: Map<string, string>; files: WrittenUpload[] }> => {
  const contentType = request.headers.get("content-type");
  if (!request.body || !contentType) throw new InvalidMultipartBodyError();
  const fields = new Map<string, string>();
  const writes: Promise<{ file?: WrittenUpload; error?: unknown }>[] = [];
  const inputs = new Set<PassThrough>();
  let failed = false;
  let parser: ReturnType<typeof Busboy>;
  try {
    parser = Busboy({
      headers: { "content-type": contentType },
      // The manifest grows with the file count; the request limit bounds it.
      limits: { fieldSize: Number.MAX_SAFE_INTEGER },
    });
  } catch {
    throw new InvalidMultipartBodyError();
  }
  parser.on("field", (name, value) => {
    if (!fields.has(name)) fields.set(name, value);
  });
  parser.on("file", (name, part, filename, _encoding, mimeType) => {
    if (name !== "files" || failed) {
      // The parser reports a cut-off body itself; unheard, this would crash.
      part.on("error", () => {});
      part.resume();
      return;
    }
    const { input, written } = writeIncoming(
      part,
      { name: filename, type: mimeType },
      deadline,
    );
    inputs.add(input);
    writes.push(
      written.then(
        (file) => ({ file }),
        (error: unknown) => {
          failed = true;
          return { error };
        },
      ),
    );
  });
  let parseError: unknown;
  try {
    await pipeline(Readable.fromWeb(request.body as never), parser);
  } catch (error) {
    parseError = error;
    for (const input of inputs) {
      if (!input.readableEnded) input.destroy(new InvalidMultipartBodyError());
    }
  }
  const results = await Promise.all(writes);
  const files = results.flatMap(({ file }) => (file ? [file] : []));
  const failure = results.find((result) => "error" in result);
  if (parseError || failure) {
    await releaseUnadoptedUploads(files);
    // The cause keeps a reason the body stopped, such as a size limit.
    throw parseError
      ? new InvalidMultipartBodyError(undefined, { cause: parseError })
      : failure!.error;
  }
  return { fields, files };
};

/**
 * The stored file is already within the limits, so a copy skips the size and
 * time budget. Disks that can clone (XFS, Btrfs) finish at once.
 */
const stageCopy = async (
  sourcePath: string,
  tmpPath: string,
  expectedChecksum: string | undefined,
) => {
  try {
    await copyFile(
      sourcePath,
      tmpPath,
      constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE,
    );
    const { size } = await stat(tmpPath);
    const { checksum, fileStat } = await hashFileWithStat(tmpPath);
    if (expectedChecksum && checksum !== expectedChecksum) {
      throw new UploadError("COPY_SOURCE_MISMATCH");
    }
    await syncFile(tmpPath);
    await syncDirectory(path.dirname(tmpPath));
    return { sizeBytes: size, actualChecksum: checksum, fileStat };
  } catch (error) {
    await cleanupStagedUpload(tmpPath);
    throw error;
  }
};

export const commitStagedUpload = async (
  stagedFile: Pick<StagedUploadFile, "tmpPath">,
  targetPath: string,
  options?: {
    lockKeys?: string[];
    deadline?: Date | number | null;
  },
) => {
  await commitStagedUploadWithLock({
    stagedPath: stagedFile.tmpPath,
    targetPath,
    lockKeys: options?.lockKeys ?? [],
    deadline: options?.deadline,
  });
};

export const replaceCommittedUpload = async <T>({
  stagedFile,
  targetPath,
  applyMetadataUpdate,
  lockKeys = [],
  deadline,
}: {
  stagedFile: Pick<StagedUploadFile, "tmpPath" | "uploadId">;
  targetPath: string;
  applyMetadataUpdate: () => Promise<T>;
  lockKeys?: string[];
  deadline?: Date | number | null;
}) => {
  return replaceCommittedUploadWithLock({
    stagedPath: stagedFile.tmpPath,
    targetPath,
    uploadId: stagedFile.uploadId,
    lockKeys,
    deadline,
    applyMetadataUpdate,
  });
};
