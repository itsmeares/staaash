import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";

import { getPrisma } from "@staaash/db/client";
import { verifyCommittedStorageUsage } from "@staaash/db/reconciliation";
import { beforeAll, expect, it } from "vite-plus/test";

import { authService } from "../auth/service";
import { SESSION_COOKIE_NAME } from "../auth/session";
import { app } from "../http/app";
import { getStoragePath } from "../storage";
import { createFilesService } from "./service";

const db = getPrisma();
const service = createFilesService();

beforeAll(async () => {
  await db.instance.upsert({
    where: { id: "singleton" },
    create: {
      id: "singleton",
      name: "Test drive",
      authSecret: "test-only",
      storageProtocolVersion: 2,
    },
    update: { storageProtocolVersion: 2 },
  });
});

/** A person with a browser session and one text file. */
const drive = async () => {
  const id = randomUUID();
  await db.user.create({
    data: {
      id,
      email: `${id}@save.test`,
      storageId: id,
      passwordHash: "test-only",
      preferences: { create: { onboardingCompletedAt: new Date() } },
    },
  });
  const root = await db.folder.create({
    data: { ownerUserId: id, name: "Files", isFilesRoot: true },
  });
  await mkdir(getStoragePath(`files/${id}`), { recursive: true });
  const { sessionToken } = await authService.createSession(id, {});
  const place = async (
    name: string,
    content: string,
    folderId = root.id,
    dir = `files/${id}`,
  ) => {
    await mkdir(getStoragePath(dir), { recursive: true });
    const storageKey = `${dir}/${name}`;
    const bytes = Buffer.from(content);
    await writeFile(getStoragePath(storageKey), bytes);
    return db.file.create({
      data: {
        ownerUserId: id,
        folderId,
        originalName: name,
        storageKey,
        mimeType: "text/plain",
        sizeBytes: bytes.length,
        contentChecksum: createHash("sha256").update(bytes).digest("hex"),
      },
    });
  };
  const call = (
    pathname: string,
    body: BodyInit,
    type: string,
    key: string = randomUUID(),
  ) =>
    app.request(`http://localhost:3000${pathname}`, {
      method: "POST",
      headers: {
        cookie: `${SESSION_COOKIE_NAME}=${sessionToken}`,
        host: "localhost:3000",
        origin: "http://localhost:3000",
        "content-type": type,
        "idempotency-key": key,
      },
      body,
    });
  const save = (fileId: string, revision: number, text: string, key?: string) =>
    call(
      `/api/files/files/${fileId}/content?ifRevision=${revision}`,
      new TextEncoder().encode(text),
      "application/octet-stream",
      key,
    );
  /** A browser editor save; returns the new revision. */
  const edit = async (
    fileId: string,
    revision: number,
    text: string,
    sitting: string,
  ) => {
    const response = await call(
      `/api/files/files/${fileId}/content?ifRevision=${revision}&editSession=${sitting}`,
      new TextEncoder().encode(text),
      "application/octet-stream",
    );
    expect(response.status).toBe(200);
    return ((await response.json()) as { file: { storageRevision: number } })
      .file.storageRevision;
  };
  const post = (pathname: string, json: unknown = {}) =>
    call(pathname, JSON.stringify(json), "application/json");
  return {
    id,
    root,
    place,
    save,
    edit,
    post,
    actor: { actorUserId: id, actorRole: "member" as const },
  };
};

const onDisk = async (fileId: string) => {
  const file = await db.file.findUniqueOrThrow({ where: { id: fileId } });
  return readFile(getStoragePath(file.storageKey), "utf8");
};

it("answers a save sent again with its first answer, so a lost reply can be found", async () => {
  const owner = await drive();
  const file = await owner.place("notes.txt", "first\n");
  const key = randomUUID();

  const first = await owner.save(
    file.id,
    file.storageRevision,
    "second\n",
    key,
  );
  const again = await owner.save(
    file.id,
    file.storageRevision,
    "second\n",
    key,
  );

  type Saved = { file: { id: string; storageRevision: number } };
  const firstFile = ((await first.json()) as Saved).file;
  expect(again.status).toBe(200);
  expect(((await again.json()) as Saved).file).toMatchObject({
    id: firstFile.id,
    storageRevision: firstFile.storageRevision,
  });
  expect(await onDisk(file.id)).toBe("second\n");
  expect(await db.fileVersion.count({ where: { fileId: file.id } })).toBe(1);
});

it("saves over the read revision and keeps the old text as a version", async () => {
  const owner = await drive();
  const file = await owner.place("notes.txt", "first\n");

  const response = await owner.save(file.id, file.storageRevision, "second\n");
  expect(response.status).toBe(200);
  const { file: saved } = (await response.json()) as {
    file: { id: string; storageRevision: number; sizeBytes: number };
  };
  expect(saved).toMatchObject({ id: file.id, sizeBytes: 7 });
  expect(saved.storageRevision).toBeGreaterThan(file.storageRevision);
  expect(await onDisk(file.id)).toBe("second\n");
  expect(await db.fileVersion.count({ where: { fileId: file.id } })).toBe(1);
  expect(
    await db.recentFile.findUnique({
      where: { userId_fileId: { userId: owner.id, fileId: file.id } },
      select: { lastAction: true },
    }),
  ).toEqual({ lastAction: "edited" });
});

it("keeps one version per editor sitting, and the first until deleted", async () => {
  const owner = await drive();
  const file = await owner.place("notes.txt", "first\n");
  const versionsOf = async () => {
    const versions = await db.fileVersion.findMany({
      where: { fileId: file.id },
      orderBy: { createdAt: "desc" },
    });
    return Promise.all(
      versions.map(async (version) => ({
        text: await readFile(getStoragePath(version.storageKey), "utf8"),
        kept: version.keptUntilDeleted,
      })),
    );
  };

  let revision = file.storageRevision;
  for (const text of ["a1\n", "a2\n", "a3\n"]) {
    revision = await owner.edit(file.id, revision, text, "sitting-a");
  }
  expect(await onDisk(file.id)).toBe("a3\n");
  expect(await versionsOf()).toEqual([{ text: "first\n", kept: true }]);

  for (const text of ["b1\n", "b2\n"]) {
    revision = await owner.edit(file.id, revision, text, "sitting-b");
  }
  expect(await owner.save(file.id, revision, "plain\n")).toHaveProperty(
    "status",
    200,
  );
  expect(await versionsOf()).toEqual([
    { text: "b2\n", kept: false },
    { text: "a3\n", kept: false },
    { text: "first\n", kept: true },
  ]);
  await expect(verifyCommittedStorageUsage()).resolves.toBeUndefined();
});

it("adds a version every half hour of a long editor sitting", async () => {
  const owner = await drive();
  const file = await owner.place("notes.txt", "first\n");
  let revision = await owner.edit(
    file.id,
    file.storageRevision,
    "morning\n",
    "all-day",
  );
  revision = await owner.edit(file.id, revision, "noon\n", "all-day");
  expect(await db.fileVersion.count({ where: { fileId: file.id } })).toBe(1);

  // The sitting's version is from more than half an hour ago.
  await db.fileVersion.updateMany({
    where: { fileId: file.id },
    data: { createdAt: new Date(Date.now() - 31 * 60_000) },
  });
  revision = await owner.edit(file.id, revision, "evening\n", "all-day");
  await owner.edit(file.id, revision, "night\n", "all-day");

  const versions = await db.fileVersion.findMany({
    where: { fileId: file.id },
    orderBy: { createdAt: "desc" },
  });
  expect(
    await Promise.all(
      versions.map(async (version) => [
        await readFile(getStoragePath(version.storageKey), "utf8"),
        version.keptUntilDeleted,
      ]),
    ),
  ).toEqual([
    ["noon\n", false],
    ["first\n", true],
  ]);
});

it("refuses a save over a revision that is no longer current", async () => {
  const owner = await drive();
  const file = await owner.place("notes.txt", "first\n");
  expect(
    (await owner.save(file.id, file.storageRevision, "mine\n")).status,
  ).toBe(200);

  const stale = await owner.save(file.id, file.storageRevision, "theirs\n");
  expect(stale.status).toBe(409);
  expect(await stale.json()).toMatchObject({
    code: "REVISION_MISMATCH",
    details: { parentId: owner.root.id },
  });
  expect(await onDisk(file.id)).toBe("mine\n");
});

it("makes no new file when the file left its name before the save landed", async () => {
  const owner = await drive();
  const file = await owner.place("notes.txt", "first\n");

  // The route read "Old name.txt", then the file was renamed before the commit.
  await expect(
    service.uploadFiles({
      ...owner.actor,
      folderId: owner.root.id,
      idempotencyKey: randomUUID(),
      items: [
        {
          clientKey: "save",
          originalName: "Old name.txt",
          conflictStrategy: "replace",
          ifFileId: file.id,
          ifRevision: file.storageRevision,
          replaceOnly: true,
          file: new File(["edited\n"], "Old name.txt"),
        },
      ],
    }),
  ).rejects.toMatchObject({ code: "REVISION_MISMATCH" });
  expect(
    await db.file.count({ where: { ownerUserId: owner.id, deletedAt: null } }),
  ).toBe(1);
  expect(await onDisk(file.id)).toBe("first\n");
});

it("points a stale save at where the file went when another file took its name", async () => {
  const owner = await drive();
  const moved = await db.folder.create({
    data: { ownerUserId: owner.id, parentId: owner.root.id, name: "Moved" },
  });
  // Read as Files/notes.txt; then it moved and another file took the name.
  const file = await owner.place(
    "notes.txt",
    "first\n",
    moved.id,
    `files/${owner.id}/Moved`,
  );
  const other = await owner.place("notes.txt", "other\n");
  const save = () =>
    service.uploadFiles({
      ...owner.actor,
      folderId: owner.root.id,
      idempotencyKey: randomUUID(),
      items: [
        {
          clientKey: "save",
          originalName: "notes.txt",
          conflictStrategy: "replace",
          ifFileId: file.id,
          ifRevision: file.storageRevision,
          replaceOnly: true,
          file: new File(["edited\n"], "notes.txt"),
        },
      ],
    });

  await expect(save()).rejects.toMatchObject({
    code: "REVISION_MISMATCH",
    details: { parentId: moved.id },
  });
  await db.file.update({
    where: { id: file.id },
    data: { deletedAt: new Date() },
  });
  await expect(save()).rejects.toMatchObject({ code: "FILE_NOT_FOUND" });
  expect(await onDisk(other.id)).toBe("other\n");
  expect(await onDisk(file.id)).toBe("first\n");
});

it("hides where the file went when it moved into a closed Locked", async () => {
  const owner = await drive();
  expect((await owner.post("/api/locked/pin", { pin: "246810" })).status).toBe(
    200,
  );
  const lockedRoot = await db.folder.findFirstOrThrow({
    where: { ownerUserId: owner.id, isLockedRoot: true },
  });
  // Read in Files, then moved into Locked before the save landed.
  const file = await owner.place(
    "secret.txt",
    "secret\n",
    lockedRoot.id,
    `files/${owner.id}/.staaash-locked`,
  );

  await expect(
    service.uploadFiles({
      ...owner.actor,
      folderId: owner.root.id,
      idempotencyKey: randomUUID(),
      items: [
        {
          clientKey: "save",
          originalName: "secret.txt",
          conflictStrategy: "replace",
          ifFileId: file.id,
          ifRevision: file.storageRevision,
          replaceOnly: true,
          file: new File(["edited\n"], "secret.txt"),
        },
      ],
    }),
  ).rejects.toMatchObject({ code: "LOCKED" });
  expect(await onDisk(file.id)).toBe("secret\n");
});

it("does not save into a trashed file or another person's file", async () => {
  const owner = await drive();
  const other = await drive();
  const trashed = await owner.place("old.txt", "old\n");
  await db.file.update({
    where: { id: trashed.id },
    data: { deletedAt: new Date() },
  });
  const theirs = await other.place("theirs.txt", "theirs\n");

  expect(
    (await owner.save(trashed.id, trashed.storageRevision, "x")).status,
  ).toBe(404);
  expect(
    (await owner.save(theirs.id, theirs.storageRevision, "x")).status,
  ).toBe(404);
  expect(await onDisk(theirs.id)).toBe("theirs\n");
});

it("saves in Locked only while Locked is open", async () => {
  const owner = await drive();
  expect((await owner.post("/api/locked/pin", { pin: "246810" })).status).toBe(
    200,
  );
  const lockedRoot = await db.folder.findFirstOrThrow({
    where: { ownerUserId: owner.id, isLockedRoot: true },
  });
  const file = await owner.place(
    "secret.txt",
    "secret\n",
    lockedRoot.id,
    `files/${owner.id}/.staaash-locked`,
  );
  expect(
    (await owner.save(file.id, file.storageRevision, "open\n")).status,
  ).toBe(200);
  expect((await owner.post("/api/locked/lock")).status).toBe(200);
  const opened = await db.file.findUniqueOrThrow({ where: { id: file.id } });

  const response = await owner.save(file.id, opened.storageRevision, "x");
  expect(response.status).toBe(403);
  expect(await onDisk(file.id)).toBe("open\n");
});
