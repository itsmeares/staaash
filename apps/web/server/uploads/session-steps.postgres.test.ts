import { randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

import { afterEach, beforeAll, expect, it, vi } from "vite-plus/test";

import {
  createInstance,
  createOwner,
  createStoredFile,
  insert,
  row,
  sql,
} from "../plain-sql.test-helper";
import { getTmpUploadPath } from "../storage";
import { writeUploadChunk } from "./chunk-upload";
import {
  cancelAndCleanupResumableSession,
  createResumableSession,
  findActiveResumableSession,
  findCompletedResumableSession,
  findResumableSessionStatus,
} from "./session-service";

let owner: Awaited<ReturnType<typeof createOwner>>;

beforeAll(async () => {
  await createInstance();
  await insert("SystemSettings", { id: "singleton" });
  owner = await createOwner();
});

afterEach(() => vi.unstubAllEnvs());

const send = async (id: string, text: string, start: number, total: number) => {
  const uploadSession = (await findActiveResumableSession(id, owner.id))!;
  return writeUploadChunk({
    request: new Request("https://drive.example/upload", {
      method: "PATCH",
      headers: {
        "content-range": `bytes ${start}-${start + text.length - 1}/${total}`,
      },
      body: text,
    }),
    uploadSession,
    ownerUserId: owner.id,
  });
};

it("takes an old client's file piece by piece and keeps count", async () => {
  const session = await createResumableSession({
    ownerUserId: owner.id,
    folderId: owner.rootId,
    originalName: "old-client.txt",
    mimeType: "text/plain",
    totalSizeBytes: 10,
    expectedChecksum: null,
    conflictStrategy: "fail",
    protocolVersion: 1,
    chunkSizeBytes: null,
  });
  expect(await (await send(session.id, "hello", 0, 10)).json()).toEqual({
    receivedBytes: 5,
  });
  expect(await row("UploadSession", session.id)).toMatchObject({
    status: "receiving",
    receivedBytes: 5,
  });
  // A piece that does not follow the last one changes nothing.
  expect((await send(session.id, "x", 8, 10)).status).toBe(400);
  await send(session.id, "world", 5, 10);
  const stored = (await row("UploadSession", session.id))!;
  expect(stored).toMatchObject({ receivedBytes: 10 });
  expect(await readFile(stored.tmpPath as string, "utf8")).toBe("helloworld");
});

it("tells a finished upload from one that is still going", async () => {
  const file = await createStoredFile(owner, owner.rootId, "done.txt");
  const add = async (status: string, committedFileId: string | null) => {
    const tmpPath = getTmpUploadPath(`rs-${randomUUID()}`);
    await mkdir(path.dirname(tmpPath), { recursive: true });
    await writeFile(tmpPath, "");
    return insert("UploadSession", {
      ownerUserId: owner.id,
      originalName: "done.txt",
      mimeType: "text/plain",
      totalSizeBytes: 5,
      tmpPath,
      conflictStrategy: "fail",
      status,
      committedFileId,
      terminalAt: status === "completed" ? new Date() : null,
      expiresAt: new Date(Date.now() + 60_000),
    });
  };
  const done = await add("completed", file.id);
  const lost = await add("completed", null);
  const going = await add("committing", null);
  expect(await findCompletedResumableSession(done.id, owner.id)).toMatchObject({
    id: done.id,
    committedFileId: file.id,
    totalSizeBytes: 5,
  });
  expect(await findCompletedResumableSession(lost.id, owner.id)).toBeNull();
  expect(await findResumableSessionStatus(going.id, owner.id)).toEqual({
    status: "committing",
  });
  expect(await findResumableSessionStatus(going.id, "someone else")).toBeNull();
});

it("remembers why the part of a cancelled upload could not be removed", async () => {
  const session = await createResumableSession({
    ownerUserId: owner.id,
    folderId: owner.rootId,
    originalName: "stuck.txt",
    mimeType: "text/plain",
    totalSizeBytes: 10,
    expectedChecksum: null,
    conflictStrategy: "fail",
    protocolVersion: 1,
    chunkSizeBytes: null,
  });
  const tmpPath = path.join(getTmpUploadPath("x"), "../../outside");
  await sql(`UPDATE "UploadSession" SET "tmpPath" = $2 WHERE id = $1`, [
    session.id,
    tmpPath,
  ]);
  expect(
    await cancelAndCleanupResumableSession({
      id: session.id,
      ownerUserId: owner.id,
      tmpPath,
    }),
  ).toBe(false);
  expect(await row("UploadSession", session.id)).toMatchObject({
    status: "cancelled",
    stagingReleasedAt: null,
    cleanupAttemptCount: 1,
    cleanupLastError: "Session staging path is outside the temporary root.",
  });
});

it("takes the pieces of an upload on a computer that is not in UTC", async () => {
  const session = await createResumableSession({
    ownerUserId: owner.id,
    folderId: owner.rootId,
    originalName: "tokyo.txt",
    mimeType: "text/plain",
    totalSizeBytes: 5,
    expectedChecksum: null,
    conflictStrategy: "fail",
    protocolVersion: 2,
    chunkSizeBytes: 1024 * 1024,
  });
  vi.stubEnv("TZ", "Asia/Tokyo");
  const before = Date.now();
  expect(new Date(before).getTimezoneOffset()).toBe(-540);
  const response = await send(session.id, "hello", 0, 5);
  expect(await response.json()).toMatchObject({ receivedBytes: 5 });
  const stored = (await row("UploadSession", session.id))!;
  const wait = new Date(stored.updatedAt as string).getTime() - before;
  expect(wait).toBeGreaterThanOrEqual(0);
  expect(wait).toBeLessThan(60_000);
});
