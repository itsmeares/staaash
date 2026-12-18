import { createWriteStream } from "node:fs";
import { mkdir, open } from "node:fs/promises";
import path from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";

import {
  assertStorageProtocolReady,
  StorageProtocolNotReadyError,
} from "@/server/durable-storage-mutation";
import { getUploadChunkIndex } from "@/server/uploads/chunk-protocol";
import { hashRecordedChunk } from "@/server/uploads/rolling-checksum";
import {
  type ResumableSession,
  updateSessionProgress,
  writeAndRecordUploadChunk,
} from "@/server/uploads/session-service";

type UploadRange = { start: number; end: number };

const storageProtocolUnavailableResponse = (error: unknown) =>
  error instanceof StorageProtocolNotReadyError
    ? Response.json(
        { error: error.message, code: error.code },
        { status: error.status },
      )
    : null;

export const requireStorageProtocol = async () => {
  try {
    await assertStorageProtocolReady();
    return null;
  } catch (error) {
    const response = storageProtocolUnavailableResponse(error);
    if (response) return response;
    throw error;
  }
};

const parseContentRange = (
  header: string,
  totalSizeBytes: number,
): UploadRange | null => {
  const match = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(header);
  if (!match) return null;
  const start = Number(match[1]);
  const end = Number(match[2]);
  const total = Number(match[3]);
  if (total !== totalSizeBytes) return null;
  if (start > end || end >= total) return null;
  return { start, end };
};

const exactLengthStream = (expectedLength: number) => {
  let receivedLength = 0;
  return {
    stream: new Transform({
      transform(rawChunk, _encoding, callback) {
        const chunk = Buffer.isBuffer(rawChunk)
          ? rawChunk
          : Buffer.from(rawChunk as Uint8Array);
        if (receivedLength + chunk.length > expectedLength) {
          callback(new Error("CHUNK_LENGTH_MISMATCH"));
          return;
        }
        receivedLength += chunk.length;
        callback(null, chunk);
      },
      flush(callback) {
        callback(
          receivedLength === expectedLength
            ? undefined
            : new Error("CHUNK_LENGTH_MISMATCH"),
        );
      },
    }),
    getReceivedLength: () => receivedLength,
  };
};

const validateContentLength = (
  request: Request,
  expectedLength: number,
): Response | null => {
  const header = request.headers.get("content-length");
  if (header === null) return null;

  const contentLength = Number(header);
  if (!Number.isFinite(contentLength) || contentLength === expectedLength) {
    return null;
  }
  return Response.json(
    { error: `Chunk length mismatch. Expected ${expectedLength} bytes.` },
    { status: 400 },
  );
};

const writeParallelUploadChunk = async ({
  request,
  body,
  uploadSession,
  ownerUserId,
  range,
  chunkIndex,
  expectedLength,
}: {
  request: Request;
  body: Readable | undefined;
  uploadSession: ResumableSession;
  ownerUserId: string;
  range: UploadRange;
  chunkIndex: number;
  expectedLength: number;
}) => {
  return writeAndRecordUploadChunk({
    sessionId: uploadSession.id,
    ownerUserId,
    chunkIndex,
    startByte: range.start,
    endByte: range.end,
    sizeBytes: expectedLength,
    writeBytes: async (lockSignal) => {
      await mkdir(path.dirname(uploadSession.tmpPath), { recursive: true });
      // Node's own request stream: going through request.body converts each
      // block to a web stream and back and copies it, which used most of the
      // main thread while uploads arrived.
      const input =
        body ??
        (request.body
          ? Readable.fromWeb(request.body as never)
          : Readable.from([]));
      const validator = exactLengthStream(expectedLength);
      const output = createWriteStream(uploadSession.tmpPath, {
        flags: "r+",
        start: range.start,
        flush: true,
      });
      await pipeline(input, validator.stream, output, {
        signal: AbortSignal.any([request.signal, lockSignal]),
      });
      return validator.getReceivedLength();
    },
  });
};

const chunkConflictResponse = (
  error: unknown,
  expectedLength: number,
): Response | null => {
  if (!(error instanceof Error)) return null;
  if (error.message === "CHUNK_RANGE_CONFLICT") {
    return Response.json(
      { error: "Chunk index conflicts with an existing completed range." },
      { status: 400 },
    );
  }
  if (error.message === "CHUNK_LENGTH_MISMATCH") {
    return Response.json(
      { error: `Chunk length mismatch. Expected ${expectedLength} bytes.` },
      { status: 400 },
    );
  }
  if (error.message === "UPLOAD_CHUNK_LOCK_TIMEOUT") {
    return Response.json(
      { error: "This upload chunk is busy. Retry shortly." },
      { status: 503, headers: { "retry-after": "1" } },
    );
  }
  return null;
};

const handleParallelChunkUpload = async ({
  request,
  body,
  uploadSession,
  ownerUserId,
  range,
}: {
  request: Request;
  body: Readable | undefined;
  uploadSession: ResumableSession;
  ownerUserId: string;
  range: UploadRange;
}): Promise<Response> => {
  const chunkIndex = getUploadChunkIndex({
    range,
    totalSizeBytes: uploadSession.totalSizeBytes,
    chunkSizeBytes: uploadSession.chunkSizeBytes!,
  });
  if (chunkIndex === null) {
    return Response.json(
      { error: "Chunk range is not aligned to the negotiated chunk size." },
      { status: 400 },
    );
  }

  const expectedLength = range.end - range.start + 1;
  const invalidLengthResponse = validateContentLength(request, expectedLength);
  if (invalidLengthResponse) return invalidLengthResponse;

  try {
    const receivedBytes = await writeParallelUploadChunk({
      request,
      body,
      uploadSession,
      ownerUserId,
      range,
      chunkIndex,
      expectedLength,
    });
    hashRecordedChunk(
      { ...uploadSession, chunkSizeBytes: uploadSession.chunkSizeBytes! },
      chunkIndex,
    );
    return Response.json({ receivedBytes, chunkIndex });
  } catch (error) {
    const response = chunkConflictResponse(error, expectedLength);
    if (response) return response;
    throw error;
  }
};

const handleLegacyChunkUpload = async ({
  request,
  uploadSession,
  range,
}: {
  request: Request;
  uploadSession: ResumableSession;
  range: UploadRange;
}): Promise<Response> => {
  if (range.start !== uploadSession.receivedBytes) {
    return Response.json(
      {
        error: "Out-of-sequence chunk. Upload from receivedBytes.",
        receivedBytes: uploadSession.receivedBytes,
      },
      { status: 400 },
    );
  }

  const buffer = Buffer.from(await request.arrayBuffer());
  const expectedLength = range.end - range.start + 1;
  if (buffer.length !== expectedLength) {
    return Response.json(
      { error: `Chunk length mismatch. Expected ${expectedLength} bytes.` },
      { status: 400 },
    );
  }

  await mkdir(path.dirname(uploadSession.tmpPath), { recursive: true });
  const fileHandle = await open(
    uploadSession.tmpPath,
    range.start === 0 ? "w" : "r+",
  );
  try {
    if (range.start > 0) await fileHandle.truncate(range.start);
    await fileHandle.write(buffer, 0, buffer.length, range.start);
    await fileHandle.sync();
  } finally {
    await fileHandle.close();
  }

  const newReceivedBytes = range.end + 1;
  await updateSessionProgress(uploadSession.id, newReceivedBytes);
  return Response.json({ receivedBytes: newReceivedBytes });
};

/** Writes one Content-Range chunk into the session's staging file. */
export const writeUploadChunk = async ({
  request,
  body,
  uploadSession,
  ownerUserId,
}: {
  request: Request;
  /** The request body as Node's stream, when the Node server gives one. */
  body?: Readable;
  uploadSession: ResumableSession;
  ownerUserId: string;
}): Promise<Response> => {
  const rangeHeader = request.headers.get("content-range");
  if (!rangeHeader) {
    return Response.json(
      { error: "Content-Range header is required." },
      { status: 400 },
    );
  }

  const range = parseContentRange(rangeHeader, uploadSession.totalSizeBytes);
  if (!range) {
    return Response.json(
      { error: "Invalid Content-Range header." },
      { status: 400 },
    );
  }

  if (
    uploadSession.protocolVersion >= 2 &&
    uploadSession.chunkSizeBytes !== null
  ) {
    return handleParallelChunkUpload({
      request,
      body,
      uploadSession,
      ownerUserId,
      range,
    });
  }

  return handleLegacyChunkUpload({ request, uploadSession, range });
};
