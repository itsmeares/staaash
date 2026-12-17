import { createHash, type Hash } from "node:crypto";
import { createReadStream } from "node:fs";

import { UPLOAD_SESSION_TTL_MS } from "@/server/uploads/session-state";

type RollingChecksum = {
  hash: Hash;
  /** Every byte before this one is in the hash. */
  hashedBytes: number;
  /** Recorded pieces that wait for an earlier one. */
  waiting: Set<number>;
  reading: Promise<void>;
  failed: boolean;
  touchedAt: number;
};

type RollingSession = {
  id: string;
  tmpPath: string;
  totalSizeBytes: number;
  chunkSizeBytes: number;
};

// Kept in this process only. After a restart, or when a piece came in before
// it, the finish reads the whole file as before.
const rolling = new Map<string, RollingChecksum>();

const forgetAbandoned = (now: number) => {
  for (const [id, entry] of rolling) {
    if (now - entry.touchedAt > UPLOAD_SESSION_TTL_MS) rolling.delete(id);
  }
};

const hashRange = async (
  entry: RollingChecksum,
  tmpPath: string,
  start: number,
  length: number,
) => {
  let read = 0;
  for await (const block of createReadStream(tmpPath, {
    start,
    end: start + length - 1,
  }) as AsyncIterable<Buffer>) {
    entry.hash.update(block);
    read += block.length;
  }
  if (read !== length) throw new Error("Staging file ended early.");
  entry.hashedBytes += length;
};

const hashReadyPieces = async (
  entry: RollingChecksum,
  session: RollingSession,
) => {
  while (entry.hashedBytes < session.totalSizeBytes) {
    const next = entry.hashedBytes / session.chunkSizeBytes;
    if (!entry.waiting.delete(next)) return;
    await hashRange(
      entry,
      session.tmpPath,
      entry.hashedBytes,
      Math.min(
        session.chunkSizeBytes,
        session.totalSizeBytes - entry.hashedBytes,
      ),
    );
  }
};

/**
 * Hashes a recorded piece as soon as every piece before it is in, so the
 * finish does not read the whole file again. A recorded piece is never
 * written again, and the finish starts only after every piece write ends.
 */
export const hashRecordedChunk = (
  session: RollingSession,
  chunkIndex: number,
) => {
  const now = Date.now();
  forgetAbandoned(now);
  let entry = rolling.get(session.id);
  if (!entry) {
    entry = {
      hash: createHash("sha256"),
      hashedBytes: 0,
      waiting: new Set(),
      reading: Promise.resolve(),
      failed: false,
      touchedAt: now,
    };
    rolling.set(session.id, entry);
  }
  entry.touchedAt = now;
  if (chunkIndex * session.chunkSizeBytes < entry.hashedBytes) return;
  entry.waiting.add(chunkIndex);
  const current = entry;
  current.reading = current.reading
    .then(() =>
      current.failed ? undefined : hashReadyPieces(current, session),
    )
    .catch(() => {
      current.failed = true;
    });
};

/** The SHA-256 of every byte when this process hashed them all, otherwise null. */
export const takeRollingChecksum = async (
  sessionId: string,
  totalSizeBytes: number,
) => {
  const entry = rolling.get(sessionId);
  if (!entry) return null;
  rolling.delete(sessionId);
  await entry.reading;
  return entry.failed || entry.hashedBytes !== totalSizeBytes
    ? null
    : entry.hash.digest("hex");
};

/** A cancelled upload stops reading its pieces and frees its state. */
export const forgetRollingChecksum = (sessionId: string) => {
  const entry = rolling.get(sessionId);
  if (!entry) return;
  entry.failed = true;
  rolling.delete(sessionId);
};
