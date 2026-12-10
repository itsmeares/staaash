import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";

import { getPrisma } from "@staaash/db/client";
import { beforeAll, expect, it, vi } from "vite-plus/test";

import { prismaFilesRepository } from "@/server/files/repository";
import { app } from "@/server/http/app";
import { getStoragePath } from "@/server/storage";

import { sharingService } from "./service";

const db = getPrisma();
const json = { "content-type": "application/json" };

beforeAll(async () => {
  await db.instance.upsert({
    where: { id: "singleton" },
    create: {
      id: "singleton",
      name: "Upload link test",
      storageProtocolVersion: 2,
    },
    update: { storageProtocolVersion: 2 },
  });
  // Other files in this run leave tight upload limits behind.
  await db.systemSettings.deleteMany();
  await db.systemSettings.create({ data: { id: "singleton" } });
});

const setup = async (settings: {
  senderName?: "off" | "optional" | "required";
  uploadLimitBytes?: number | null;
}) => {
  const id = randomUUID();
  const owner = await db.user.create({
    data: {
      id,
      email: `${id}@upload-link.test`,
      storageId: id,
      passwordHash: "test-only",
    },
  });
  const root = await db.folder.create({
    data: { ownerUserId: owner.id, name: "Files", isFilesRoot: true },
  });
  const inbox = await db.folder.create({
    data: { ownerUserId: owner.id, name: "Inbox", parentId: root.id },
  });
  await mkdir(getStoragePath(`files/${owner.storageId}/Inbox`), {
    recursive: true,
  });
  const { token, share } = await sharingService.createOrReissueShare({
    actorUserId: owner.id,
    actorRole: "member",
    targetType: "folder",
    folderId: inbox.id,
    access: "upload",
    ...settings,
  });
  return { owner, root, inbox, token, shareId: share.id };
};

const post = (path: string, body: unknown) =>
  app.request(path, {
    method: "POST",
    headers: json,
    body: JSON.stringify(body),
  });

const prepare = (token: string, senderName: string | null) =>
  post(`/s/${token}/uploads/prepare`, { senderName });

const start = (token: string, folderId: string, name: string, size: number) =>
  post(`/s/${token}/uploads`, {
    folderId,
    originalName: name,
    mimeType: "text/plain",
    totalSizeBytes: size,
  });

const send = async (
  token: string,
  folderId: string,
  name: string,
  beforeComplete?: () => Promise<unknown>,
) => {
  const bytes = Buffer.from(`${name} ${randomUUID()}`);
  const started = await start(token, folderId, name, bytes.length);
  expect(started.status).toBe(201);
  const { id } = (await started.json()) as { id: string };
  const chunk = await app.request(`/s/${token}/uploads/${id}`, {
    method: "PATCH",
    headers: {
      "content-type": "application/octet-stream",
      "content-range": `bytes 0-${bytes.length - 1}/${bytes.length}`,
      "content-length": String(bytes.length),
    },
    body: bytes,
  });
  expect(chunk.status).toBe(200);
  await beforeComplete?.();
  const done = await post(`/s/${token}/uploads/${id}/complete`, {
    expectedChecksum: createHash("sha256").update(bytes).digest("hex"),
  });
  return { done, bytes };
};

const filesIn = (folderId: string) =>
  db.file.findMany({
    where: { folderId, deletedAt: null },
    orderBy: { createdAt: "asc" },
  });

it("puts a visitor's files in a folder named after them, and never overwrites", async () => {
  const { owner, inbox, token, shareId } = await setup({
    senderName: "required",
  });

  const unnamed = await prepare(token, "  ");
  expect(unnamed.status).toBe(400);
  expect(await unnamed.json()).toMatchObject({
    code: "SHARE_SENDER_NAME_REQUIRED",
  });

  const prepared = await prepare(token, " Kim / Lee ");
  expect(prepared.status).toBe(200);
  const { folderId } = (await prepared.json()) as { folderId: string };
  const senderFolder = await db.folder.findUniqueOrThrow({
    where: { id: folderId },
  });
  expect(senderFolder).toMatchObject({ name: "Kim - Lee", parentId: inbox.id });

  const first = await send(token, folderId, "quote.txt");
  const second = await send(token, folderId, "quote.txt");
  expect(first.done.status).toBe(201);
  expect(second.done.status).toBe(201);
  // The visitor only hears back the name they sent, not the one it got.
  expect(await second.done.json()).toEqual({ name: "quote.txt" });

  const files = await filesIn(folderId);
  expect(files.map((file) => file.originalName)).toEqual([
    "quote.txt",
    expect.not.stringMatching(/^quote\.txt$/),
  ]);
  for (const [index, { bytes }] of [first, second].entries())
    await expect(
      readFile(
        getStoragePath(
          `files/${owner.storageId}/Inbox/Kim - Lee/${files[index]!.originalName}`,
        ),
      ),
    ).resolves.toEqual(bytes);

  const link = await db.shareLink.findUniqueOrThrow({ where: { id: shareId } });
  expect(link.receivedFiles).toBe(2);
  expect(link.receivedBytes).toBe(
    BigInt(first.bytes.length + second.bytes.length),
  );
  expect(link.lastReceivedAt).not.toBeNull();
});

it("gives a sent folder a free name instead of merging it", async () => {
  const { owner, inbox, token } = await setup({ senderName: "off" });
  await db.folder.create({
    data: { ownerUserId: owner.id, name: "Scans", parentId: inbox.id },
  });

  const prepared = await post(`/s/${token}/uploads/prepare`, {
    senderName: "ignored",
    paths: ["Scans", "Scans/2026"],
  });
  expect(prepared.status).toBe(200);
  const { folderId, folders } = (await prepared.json()) as {
    folderId: string;
    folders: Array<{ path: string; folderId: string }>;
  };
  expect(folderId).toBe(inbox.id);
  const top = await db.folder.findUniqueOrThrow({
    where: { id: folders[0]!.folderId },
  });
  expect(top.parentId).toBe(inbox.id);
  expect(top.name).not.toBe("Scans");
  const nested = await db.folder.findUniqueOrThrow({
    where: { id: folders[1]!.folderId },
  });
  expect(nested).toMatchObject({ name: "2026", parentId: top.id });
});

it("takes a free name when another sender creates the folder first", async () => {
  const { owner, inbox, token } = await setup({ senderName: "off" });
  // Another sender's "Scans" lands after this request looked at the folder.
  const lookedEarlier = vi
    .spyOn(prismaFilesRepository, "listChildFolders")
    .mockImplementationOnce(async () => {
      await db.folder.create({
        data: { ownerUserId: owner.id, name: "Scans", parentId: inbox.id },
      });
      return [];
    });

  const prepared = await post(`/s/${token}/uploads/prepare`, {
    senderName: null,
    paths: ["Scans"],
  });
  lookedEarlier.mockRestore();

  expect(prepared.status).toBe(200);
  const { folders } = (await prepared.json()) as {
    folders: Array<{ folderId: string }>;
  };
  const top = await db.folder.findUniqueOrThrow({
    where: { id: folders[0]!.folderId },
  });
  expect(top).toMatchObject({ parentId: inbox.id });
  expect(top.name).not.toBe("Scans");
});

it("shows a visitor nothing that is in the folder", async () => {
  const { owner, inbox, token } = await setup({});
  const kept = await db.file.create({
    data: {
      ownerUserId: owner.id,
      folderId: inbox.id,
      originalName: "private.txt",
      storageKey: `files/${owner.storageId}/Inbox/private.txt`,
      mimeType: "text/plain",
      sizeBytes: 1,
    },
  });

  const view = await app.request(`/s/${token}/view?folderId=${inbox.id}`);
  const body = await view.text();
  expect(JSON.parse(body)).toMatchObject({
    resolution: { kind: "upload", title: "Inbox" },
  });
  expect(body).not.toContain("private.txt");
  for (const path of [
    `/s/${token}/archive`,
    `/s/${token}/files/${kept.id}/download`,
    `/s/${token}/files/${kept.id}/content`,
  ])
    expect((await app.request(path)).status).toBeGreaterThanOrEqual(400);
  const nested = await app.request(`/s/${token}/view/files/${kept.id}`);
  expect(await nested.text()).not.toContain("private.txt");
});

it("keeps uploads inside the link's folder, its size limit, and its lifetime", async () => {
  const { owner, root, token, shareId } = await setup({
    uploadLimitBytes: 100,
  });
  const { folderId } = (await (await prepare(token, null)).json()) as {
    folderId: string;
  };

  expect((await start(token, root.id, "outside.txt", 1)).status).toBe(403);

  const tooBig = await start(token, folderId, "big.txt", 101);
  expect(tooBig.status).toBe(413);
  expect(await tooBig.json()).toEqual({
    error: "This upload link has no room left for this file.",
    code: "UPLOAD_LINK_LIMIT_EXCEEDED",
  });
  const open = await start(token, folderId, "open.txt", 80);
  expect(open.status).toBe(201);
  // Bytes still on their way count against the limit too.
  expect((await start(token, folderId, "more.txt", 30)).status).toBe(413);

  await sharingService.revokeShare({
    actorUserId: owner.id,
    actorRole: "member",
    shareId,
  });
  expect((await prepare(token, null)).status).toBeGreaterThanOrEqual(400);
  expect((await start(token, folderId, "late.txt", 1)).status).toBe(
    (await prepare(token, null)).status,
  );
});

it("refuses uploads through a view link", async () => {
  const { owner, inbox } = await setup({});
  const { token } = await sharingService.createOrReissueShare({
    actorUserId: owner.id,
    actorRole: "member",
    targetType: "folder",
    folderId: inbox.id,
  });
  expect((await prepare(token, null)).status).toBeGreaterThanOrEqual(400);
  expect(
    (await start(token, inbox.id, "a.txt", 1)).status,
  ).toBeGreaterThanOrEqual(400);
});

it("refuses to finish an upload whose folder was moved out of the link", async () => {
  const { root, token } = await setup({ senderName: "optional" });
  const prepared = await prepare(token, "Robin");
  const { folderId } = (await prepared.json()) as { folderId: string };

  const { done } = await send(token, folderId, "late.txt", () =>
    db.folder.update({ where: { id: folderId }, data: { parentId: root.id } }),
  );

  expect(done.status).toBe(403);
  expect(await filesIn(folderId)).toEqual([]);
});
