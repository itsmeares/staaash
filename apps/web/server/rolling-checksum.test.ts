import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vite-plus/test";

import {
  forgetRollingChecksum,
  hashRecordedChunk,
  takeRollingChecksum,
} from "@/server/uploads/rolling-checksum";

const CHUNK = 1024;
const directories: string[] = [];

const stagedUpload = async (size: number) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "staaash-rolling-"));
  directories.push(directory);
  const bytes = Buffer.alloc(size);
  for (let i = 0; i < size; i++) bytes[i] = (i * 31 + (i >>> 8)) & 255;
  const session = {
    id: randomUUID(),
    tmpPath: path.join(directory, "upload.part"),
    totalSizeBytes: size,
    chunkSizeBytes: CHUNK,
  };
  await writeFile(session.tmpPath, bytes);
  return {
    session,
    checksum: createHash("sha256").update(bytes).digest("hex"),
  };
};

afterEach(async () => {
  await Promise.all(
    directories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true })),
  );
});

describe("checksums worked out while pieces arrive", () => {
  it("matches the whole file when pieces arrive out of order", async () => {
    const { session, checksum } = await stagedUpload(3 * CHUNK + 17);
    for (const index of [2, 0, 3, 1]) hashRecordedChunk(session, index);

    await expect(
      takeRollingChecksum(session.id, session.totalSizeBytes),
    ).resolves.toBe(checksum);
  });

  it("ignores a piece recorded twice", async () => {
    const { session, checksum } = await stagedUpload(2 * CHUNK);
    for (const index of [0, 0, 1, 0]) hashRecordedChunk(session, index);

    await expect(
      takeRollingChecksum(session.id, session.totalSizeBytes),
    ).resolves.toBe(checksum);
  });

  it("has no answer while a piece is missing", async () => {
    const { session } = await stagedUpload(3 * CHUNK);
    for (const index of [0, 2]) hashRecordedChunk(session, index);

    await expect(
      takeRollingChecksum(session.id, session.totalSizeBytes),
    ).resolves.toBeNull();
  });

  it("has no answer when the staging file cannot be read", async () => {
    const { session } = await stagedUpload(2 * CHUNK);
    await unlink(session.tmpPath);
    for (const index of [0, 1]) hashRecordedChunk(session, index);

    await expect(
      takeRollingChecksum(session.id, session.totalSizeBytes),
    ).resolves.toBeNull();
  });

  it("has no answer after the upload was cancelled", async () => {
    const { session } = await stagedUpload(2 * CHUNK);
    for (const index of [0, 1]) hashRecordedChunk(session, index);
    forgetRollingChecksum(session.id);

    await expect(
      takeRollingChecksum(session.id, session.totalSizeBytes),
    ).resolves.toBeNull();
  });

  it("has no answer for an upload this process never saw", async () => {
    await expect(takeRollingChecksum(randomUUID(), CHUNK)).resolves.toBeNull();
  });
});
