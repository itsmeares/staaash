import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

import { getDb } from "@staaash/db/client";
import {
  currentStorageChangeCursor,
  readStorageChanges,
} from "@staaash/db/storage-changes";
import { beforeAll, expect, it } from "vite-plus/test";

import { env, type OidcEnv } from "@/lib/env";

import { recoverStorageMutations } from "../../../worker/src/handlers/storage-mutation-recovery.js";
import { authCrypto } from "../auth/crypto";
import { getRequestSession } from "../auth/guards";
import { createKey } from "../auth/keys";
import { authService } from "../auth/service";
import { SESSION_COOKIE_NAME } from "../auth/session";
import { clearTrash, startClearTrash } from "../files/clear-trash";
import { createFilesService } from "../files/service";
import type { TrashListing } from "../files/types";
import { app } from "../http/app";
import { isLockedOpen } from "../http/core";
import { getSearchPage } from "../retrieval/search-page";
import { getStoragePath, getStorageRoot } from "../storage";
import { lockedService } from "./service";
import { countRows } from "../count-rows.test-helper";

const db = getDb();
const service = createFilesService();
const PIN = "246810";
const PASSWORD = "correct horse battery";

beforeAll(async () => {
  await db
    .insertInto("Instance")
    .values({
      id: "singleton",
      name: "Test drive",
      authSecret: "test-only",
      storageProtocolVersion: 2,
    })
    .onConflict((conflict) =>
      conflict.column("id").doUpdateSet({ storageProtocolVersion: 2 }),
    )
    .execute();
});

const storagePaths = () => {
  const root = getStorageRoot();
  return {
    filesRoot: root,
    tmpRoot: path.join(root, "tmp"),
    heartbeatPath: path.join(root, "tmp", "worker-heartbeat.json"),
    pendingDeleteRoot: path.join(root, "tmp", "pending-delete"),
    uploadStagingTtlMs: 1,
  };
};

const placeFile = async (
  ownerUserId: string,
  folderId: string,
  storageKey: string,
) => {
  const bytes = Buffer.from(`bytes of ${storageKey}`);
  await writeFile(getStoragePath(storageKey), bytes);
  return db
    .insertInto("File")
    .values({
      ownerUserId,
      folderId,
      originalName: storageKey.split("/").at(-1)!,
      storageKey,
      mimeType: "text/plain",
      sizeBytes: bytes.length,
      contentChecksum: createHash("sha256").update(bytes).digest("hex"),
    })
    .returningAll()
    .executeTakeFirstOrThrow();
};

/** A person with a browser session, a PIN, and one file in Locked/Secret. */
const lockedDrive = async () => {
  const id = randomUUID();
  const user = await db
    .insertInto("User")
    .values({
      id,
      email: `${id}@locked.test`,
      storageId: id,
      passwordHash: await authCrypto.hashPassword(PASSWORD),
    })
    .returningAll()
    .executeTakeFirstOrThrow();

  await db
    .insertInto("UserPreference")
    .values({ userId: id, onboardingCompletedAt: new Date() })
    .execute();
  const root = await db
    .insertInto("Folder")
    .values({ ownerUserId: id, name: "Files", isFilesRoot: true })
    .returningAll()
    .executeTakeFirstOrThrow();
  await mkdir(getStoragePath(`files/${id}`), { recursive: true });
  const { sessionToken } = await authService.createSession(user.id, {});
  const call = (
    pathname: string,
    method = "GET",
    body?: unknown,
    headers: Record<string, string> = {},
  ) =>
    app.request(`http://localhost:3000${pathname}`, {
      method,
      headers: {
        cookie: `${SESSION_COOKIE_NAME}=${sessionToken}`,
        host: "localhost:3000",
        origin: "http://localhost:3000",
        "content-type": "application/json",
        "idempotency-key": randomUUID(),
        ...headers,
      },
      body:
        body === undefined
          ? undefined
          : Buffer.isBuffer(body)
            ? new Uint8Array(body)
            : JSON.stringify(body),
    });
  const session = async () => (await getRequestSession(sessionToken))!;

  expect((await call("/api/locked/pin", "POST", { pin: PIN })).status).toBe(
    200,
  );
  const lockedRoot = await db
    .selectFrom("Folder")
    .selectAll()
    .where("ownerUserId", "=", id)
    .where("isLockedRoot", "=", true)
    .executeTakeFirstOrThrow();
  const secret = await db
    .insertInto("Folder")
    .values({ ownerUserId: id, name: "Secret", parentId: lockedRoot.id })
    .returningAll()
    .executeTakeFirstOrThrow();
  await mkdir(getStoragePath(`files/${id}/.staaash-locked/Secret`));
  const file = await placeFile(
    id,
    secret.id,
    `files/${id}/.staaash-locked/Secret/plan.txt`,
  );
  const actor = { actorUserId: id, actorRole: "member" as const };
  return { user, root, lockedRoot, secret, file, call, session, actor };
};

const changesFor = async (ownerUserId: string, after: bigint) =>
  (await readStorageChanges(getDb(), { ownerUserId, after, limit: 100 }))
    .changes;

it("marks everything under Locked, and only that, as it moves in and out", async () => {
  const { root, lockedRoot, secret, actor } = await lockedDrive();
  expect(lockedRoot.locked).toBe(true);
  expect(secret.locked).toBe(true);

  const outer = (
    await service.createFolder({ ...actor, parentId: root.id, name: "Outer" })
  ).folder;
  const inner = (
    await service.createFolder({ ...actor, parentId: outer.id, name: "Inner" })
  ).folder;
  const lockedOf = async (...ids: string[]) =>
    (
      await db
        .selectFrom("Folder")
        .select(["name", "locked"])
        .where("id", "in", ids)
        .orderBy("name")
        .execute()
    ).map(({ name, locked }) => `${name}:${locked}`);

  await service.moveFolder({
    ...actor,
    lockedOpen: true,
    folderId: outer.id,
    destinationFolderId: lockedRoot.id,
  });
  expect(await lockedOf(outer.id, inner.id)).toEqual([
    "Inner:true",
    "Outer:true",
  ]);

  await service.moveFolder({
    ...actor,
    lockedOpen: true,
    folderId: outer.id,
    destinationFolderId: root.id,
  });
  expect(await lockedOf(outer.id, inner.id, root.id)).toEqual([
    "Files:false",
    "Inner:false",
    "Outer:false",
  ]);

  // Only the tree sets the mark; a direct write keeps it.
  await db
    .updateTable("Folder")
    .set({ locked: false })
    .where("id", "in", [secret.id, outer.id])
    .execute();
  await db
    .updateTable("Folder")
    .set({ locked: true })
    .where("id", "=", inner.id)
    .returning("id")
    .executeTakeFirstOrThrow();
  expect(await lockedOf(secret.id, outer.id, inner.id)).toEqual([
    "Inner:false",
    "Outer:false",
    "Secret:true",
  ]);
});

it("refuses every file and folder route for a Locked item while Locked is closed", async () => {
  const { root, lockedRoot, secret, file, call, actor } = await lockedDrive();
  const plain = (
    await service.createFolder({ ...actor, parentId: root.id, name: "Plain" })
  ).folder;
  expect((await call("/api/locked/lock", "POST")).status).toBe(200);

  const requests: [string, string, unknown?][] = [
    ["GET", `/api/views/files/${secret.id}`],
    ["GET", `/api/views/files/${lockedRoot.id}`],
    ["POST", `/api/views/files/${secret.id}/batch`, { query: {} }],
    ["GET", `/api/views/viewer/${file.id}`],
    ["GET", `/api/views/search?q=plan&locked=1`],
    ["POST", "/api/views/trash", { locked: true }],
    ["GET", "/api/locked/tree"],
    ["POST", "/api/locked/trash/clear"],
    ["GET", `/api/files/files/${file.id}/download`],
    ["GET", `/api/files/files/${file.id}/content`],
    ["GET", `/api/files/files/${file.id}/thumbnail`],
    ["GET", `/api/files/files/${file.id}/preview`],
    ["GET", `/api/files/files/${file.id}/derivative`],
    ["POST", `/api/files/files/${file.id}/rename`, { name: "x.txt" }],
    [
      "POST",
      `/api/files/files/${file.id}/move`,
      { destinationFolderId: root.id },
    ],
    ["POST", `/api/files/files/${file.id}/trash`],
    ["POST", `/api/files/files/${file.id}/favorite`, { isFavorite: true }],
    ["POST", `/api/files/folders/${secret.id}/rename`, { name: "Open" }],
    [
      "POST",
      `/api/files/folders/${secret.id}/move`,
      { destinationFolderId: root.id },
    ],
    ["POST", `/api/files/folders/${secret.id}/trash`],
    ["POST", `/api/files/folders/${secret.id}/favorite`, { isFavorite: true }],
    ["POST", `/api/files/folders/${secret.id}/appearance`, { icon: null }],
    ["POST", "/api/files/folders", { parentId: secret.id, name: "New" }],
    [
      "POST",
      "/api/files/move",
      {
        destinationFolderId: root.id,
        items: [{ kind: "file", id: file.id }],
      },
    ],
    [
      "POST",
      "/api/files/move",
      {
        destinationFolderId: secret.id,
        items: [{ kind: "folder", id: plain.id }],
      },
    ],
    ["POST", "/api/files/archives", { ids: [file.id] }],
    ["POST", "/api/files/archives", { ids: [secret.id] }],
    [
      "POST",
      "/api/shares",
      { mode: "create", targetType: "file", fileId: file.id },
    ],
    [
      "POST",
      "/api/shares",
      { mode: "create", targetType: "folder", folderId: secret.id },
    ],
  ];

  const answers = await Promise.all(
    requests.map(async ([method, pathname, body]) => {
      const response = await call(pathname, method, body);
      const json = (await response.json().catch(() => ({}))) as {
        code?: string;
      };
      return `${method} ${pathname.replace(/[0-9a-f-]{36}|c[a-z0-9]{24}/g, ":id")} ${response.status} ${json.code ?? ""}`;
    }),
  );
  // Favorites and share links never take a Locked item, open or closed.
  expect(answers.filter((answer) => !answer.endsWith(" 403 LOCKED"))).toEqual([
    "POST /api/files/files/:id/favorite 409 LOCKED_NOT_ALLOWED",
    "POST /api/files/folders/:id/favorite 409 LOCKED_NOT_ALLOWED",
    "POST /api/shares 410 SHARE_TARGET_UNAVAILABLE",
    "POST /api/shares 410 SHARE_TARGET_UNAVAILABLE",
  ]);

  // These answer, but name nothing and keep no history.
  const selection = await call(
    `/api/views/files/${secret.id}/selection`,
    "POST",
    { query: {} },
  );
  expect(await selection.json()).toEqual({ items: [], total: 0 });
  expect(
    (await call(`/api/files/files/${file.id}/opened`, "POST")).status,
  ).toBe(204);
  expect(
    await countRows(db.selectFrom("RecentFile").where("fileId", "=", file.id)),
  ).toBe(0);

  // An upload into Locked can start, but only finishes while Locked is open.
  const upload = async (name: string) => {
    const bytes = Buffer.from(name);
    const created = await call("/api/uploads/sessions", "POST", {
      folderId: secret.id,
      originalName: name,
      mimeType: "text/plain",
      totalSizeBytes: bytes.length,
    });
    const { id } = (await created.json()) as { id: string };
    await call(`/api/uploads/sessions/${id}`, "PATCH", bytes, {
      "content-type": "application/octet-stream",
      "content-range": `bytes 0-${bytes.length - 1}/${bytes.length}`,
    });
    const done = await call(`/api/uploads/sessions/${id}/complete`, "POST", {
      expectedChecksum: createHash("sha256").update(bytes).digest("hex"),
    });
    return `${done.status} ${((await done.json()) as { code?: string }).code ?? ""}`;
  };
  expect(await upload("while-closed.txt")).toBe("403 LOCKED");
  expect((await call("/api/locked/unlock", "POST", { pin: PIN })).status).toBe(
    200,
  );
  expect(await upload("while-open.txt")).toBe("201 ");
  expect(
    (
      await db
        .selectFrom("File")
        .selectAll()
        .where("folderId", "=", secret.id)
        .orderBy("originalName")
        .execute()
    ).map((row) => row.originalName),
  ).toEqual(["plan.txt", "while-open.txt"]);
});

it("answers a repeated request for a Locked item only while Locked is open", async () => {
  const { secret, file, call } = await lockedDrive();
  const renames = [
    [`/api/files/files/${file.id}/rename`, "diary.txt"],
    [`/api/files/folders/${secret.id}/rename`, "Diary"],
  ].map(([pathname, name]) => {
    const key = randomUUID();
    return async () => {
      const response = await call(
        pathname!,
        "POST",
        { name },
        {
          "idempotency-key": key,
        },
      );
      return { status: response.status, body: await response.text(), name };
    };
  });
  const send = async () => {
    const answers = [];
    for (const rename of renames) answers.push(await rename());
    return answers;
  };

  const done = await send();
  for (const { status, body, name } of done) {
    expect(status).toBe(200);
    expect(body).toContain(name);
  }

  expect((await call("/api/locked/lock", "POST")).status).toBe(200);
  for (const { status, body, name } of await send()) {
    expect(status).toBe(403);
    expect(body).toContain('"LOCKED"');
    expect(body).not.toContain(name);
  }

  expect((await call("/api/locked/unlock", "POST", { pin: PIN })).status).toBe(
    200,
  );
  for (const { status, body, name } of await send()) {
    expect(status).toBe(200);
    expect(body).toContain(name);
  }
});

it("reports a finished change in Locked without its name while Locked is closed", async () => {
  const { secret, file, call } = await lockedDrive();
  const rename = async (item: string, name: string) => {
    const key = randomUUID();
    const renamed = await call(
      `/api/files/${item}/rename`,
      "POST",
      { name },
      {
        "idempotency-key": key,
      },
    );
    expect(renamed.status).toBe(200);
    const { id } = await db
      .selectFrom("StorageMutation")
      .select("id")
      .where("idempotencyKey", "=", key)
      .executeTakeFirstOrThrow();
    return async () =>
      (await call(`/api/files/folders/operations/${id}`)).json();
  };
  const folderStatus = await rename(`folders/${secret.id}`, "Diary");
  const fileStatus = await rename(`files/${file.id}`, "diary.txt");
  const nameless = {
    operationId: expect.any(String),
    status: "succeeded",
    totalCount: expect.any(Number),
    doneCount: expect.any(Number),
  };

  expect(await folderStatus()).toMatchObject({
    status: "succeeded",
    response: { folder: { name: "Diary" } },
  });
  expect((await call("/api/locked/lock", "POST")).status).toBe(200);
  expect(await folderStatus()).toEqual(nameless);
  // The page is for folder changes, and says no more than that for a file.
  expect(await fileStatus()).toEqual(nameless);
});

it("hides Locked from Files, search, and the move picker even while it is open", async () => {
  const { actor, call, lockedRoot, secret } = await lockedDrive();

  const files = await (await call("/api/views/files")).text();
  expect(files).not.toContain(".staaash-locked");
  expect(files).not.toContain("Secret");

  expect(
    (await getSearchPage(actor.actorUserId, "plan")).items.map(
      (item) => item.name,
    ),
  ).toEqual([]);
  expect(
    (
      await getSearchPage(actor.actorUserId, "plan", { locked: true })
    ).items.map((item) => item.name),
  ).toEqual(["plan.txt"]);

  const pathOf = async (folderId: string) =>
    (
      await service.getFilesListing({ ...actor, lockedOpen: true, folderId })
    ).breadcrumbs.map((crumb) => crumb.name);
  expect(await pathOf(lockedRoot.id)).toEqual(["Locked"]);
  expect(await pathOf(secret.id)).toEqual(["Locked", "Secret"]);
  // The page names its open folder in upload toasts and the drop overlay.
  expect(
    (
      await service.getFilesListing({
        ...actor,
        lockedOpen: true,
        folderId: lockedRoot.id,
      })
    ).currentFolder.name,
  ).toBe("Locked");

  const tree = await service.listFolderTree({ ...actor, lockedOpen: true });
  expect(tree.map((folder) => folder.name)).toEqual(["Files"]);
  const lockedTree = await service.listFolderTree(
    { ...actor, lockedOpen: true },
    { locked: true },
  );
  expect(lockedTree.map((folder) => folder.name)).toEqual(["Locked", "Secret"]);
});

it("waits after five wrong tries, even when tries arrive together", async () => {
  const { session } = await lockedDrive();
  await lockedService.lock(await session());
  const now = new Date();

  const results = await Promise.allSettled(
    Array.from({ length: 10 }, async () =>
      lockedService.unlock(await session(), "000000", now),
    ),
  );
  const codes = results.map((result) =>
    result.status === "rejected"
      ? (result.reason as { code: string }).code
      : "OPENED",
  );
  expect(codes.filter((code) => code === "LOCKED_PIN_WRONG")).toHaveLength(5);
  expect(codes.filter((code) => code === "TOO_MANY_TRIES")).toHaveLength(5);

  // The right PIN waits too.
  await expect(
    lockedService.unlock(await session(), PIN, now),
  ).rejects.toMatchObject({
    code: "TOO_MANY_TRIES",
    details: { retryAt: new Date(now.getTime() + 60_000).toISOString() },
  });

  // A wrong account password on Forgot PIN counts as a try, and the next wait is longer.
  const later = new Date(now.getTime() + 61_000);
  await expect(
    lockedService.resetPin(await session(), "not it", "135790", later),
  ).rejects.toMatchObject({
    code: "LOCKED_PASSWORD_WRONG",
    details: { retryAt: new Date(later.getTime() + 5 * 60_000).toISOString() },
  });

  const afterWait = new Date(later.getTime() + 5 * 60_000 + 1000);
  await lockedService.unlock(await session(), PIN, afterWait);
  expect(isLockedOpen(await session(), afterWait)).toBe(true);
  expect(
    await db
      .selectFrom("PasswordTry")
      .selectAll()
      .where("key", "=", `locked:${(await session()).user.id}`)
      .executeTakeFirst(),
  ).toBeUndefined();
});

it("never opens Locked for a desktop device or a key", async () => {
  const { session, user, file } = await lockedDrive();
  const browser = await session();
  const future = new Date(Date.now() + 60_000);
  expect(isLockedOpen({ ...browser, lockedUntil: future })).toBe(true);
  expect(
    isLockedOpen({ ...browser, lockedUntil: future, deviceName: "Laptop" }),
  ).toBe(false);
  await expect(
    lockedService.unlock({ ...browser, deviceName: "Laptop" }, PIN),
  ).rejects.toMatchObject({ code: "LOCKED_BROWSER_ONLY" });

  // A key can't tell a Locked item from a missing one.
  const { token } = await createKey(user.id, {
    name: "Script",
    use: "script",
    readOnly: false,
    folderId: null,
    endsInDays: null,
  });
  const trash = async (fileId: string) => {
    const response = await app.request(
      `http://localhost:3000/api/files/files/${fileId}/trash`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          host: "localhost:3000",
          "idempotency-key": randomUUID(),
        },
      },
    );
    return { status: response.status, ...((await response.json()) as object) };
  };
  expect(await trash(file.id)).toMatchObject({
    status: 404,
    code: "NOT_FOUND",
  });
  expect(await trash(randomUUID())).toMatchObject({ status: 404 });
});

it("closes after 15 quiet minutes, and a click keeps it open", async () => {
  const { session } = await lockedDrive();
  const opened = (await session()).lockedUntil!;
  const almost = new Date(opened.getTime() - 1000);
  expect(isLockedOpen(await session(), almost)).toBe(true);
  expect(isLockedOpen(await session(), new Date(opened.getTime() + 1))).toBe(
    false,
  );

  expect(await lockedService.state(await session(), almost)).toMatchObject({
    closesInMs: 1000,
  });

  expect(await lockedService.touch(await session(), almost)).toBe(15 * 60_000);
  expect((await session()).lockedUntil).toEqual(
    new Date(almost.getTime() + 15 * 60_000),
  );
  expect(
    await lockedService.touch(
      await session(),
      new Date(opened.getTime() + 16 * 60_000),
    ),
  ).toBeNull();
});

it("a click sent just before Lock does not reopen Locked", async () => {
  const { session } = await lockedDrive();
  const readBeforeLock = await session();
  await lockedService.lock(await session());

  expect(await lockedService.touch(readBeforeLock)).toBeNull();
  expect(isLockedOpen(await session())).toBe(false);
});

it("moves into Locked with a new name, forgets links and favorites, and tells devices to keep their copy", async () => {
  const { user, root, lockedRoot, call, actor } = await lockedDrive();
  await placeFile(
    user.id,
    lockedRoot.id,
    `files/${user.id}/.staaash-locked/notes.txt`,
  );
  const outside = await placeFile(
    user.id,
    root.id,
    `files/${user.id}/notes.txt`,
  );
  await db
    .insertInto("FavoriteFile")
    .values({ userId: user.id, fileId: outside.id })
    .execute();
  await db
    .insertInto("ShareLink")
    .values({
      createdByUserId: user.id,
      targetType: "file",
      fileId: outside.id,
      tokenHash: randomUUID(),
      tokenLookupKey: randomUUID(),
      expiresAt: new Date(Date.now() + 86_400_000),
    })
    .execute();
  expect((await call("/api/locked/lock", "POST")).status).toBe(200);
  const cursor = await currentStorageChangeCursor(getDb());

  // Moving in needs no PIN, only a browser.
  const started = await call("/api/files/move", "POST", {
    destinationFolderId: lockedRoot.id,
    items: [{ kind: "file", id: outside.id }],
  });
  expect(started.status).toBe(202);
  await recoverStorageMutations({
    storagePaths: storagePaths(),
    kinds: ["batch_move"],
  });

  const moved = await db
    .selectFrom("File")
    .selectAll()
    .where("id", "=", outside.id)
    .executeTakeFirstOrThrow();
  expect(moved).toMatchObject({
    folderId: lockedRoot.id,
    originalName: "notes (1).txt",
    storageKey: `files/${user.id}/.staaash-locked/notes (1).txt`,
  });
  expect(await readFile(getStoragePath(moved.storageKey), "utf8")).toBe(
    `bytes of files/${user.id}/notes.txt`,
  );
  expect(
    await countRows(
      db.selectFrom("FavoriteFile").where("fileId", "=", outside.id),
    ),
  ).toBe(0);
  expect(
    await countRows(
      db.selectFrom("ShareLink").where("fileId", "=", outside.id),
    ),
  ).toBe(0);
  expect(
    (await changesFor(user.id, cursor)).map(({ kind, path, reason }) => ({
      kind,
      path,
      reason,
    })),
  ).toEqual([{ kind: "deleted", path: "notes.txt", reason: "locked" }]);

  // Moving out needs Locked open.
  await expect(
    service.moveFile({
      ...actor,
      fileId: outside.id,
      destinationFolderId: root.id,
    }),
  ).rejects.toMatchObject({ code: "LOCKED" });
  const outCursor = await currentStorageChangeCursor(getDb());
  await service.moveFile({
    ...actor,
    lockedOpen: true,
    fileId: outside.id,
    destinationFolderId: root.id,
  });
  expect(
    (await changesFor(user.id, outCursor)).map(
      ({ kind, path, previousPath, reason }) => ({
        kind,
        path,
        previousPath,
        reason,
      }),
    ),
  ).toEqual([
    { kind: "moved", path: "notes (1).txt", previousPath: null, reason: null },
  ]);
});

it("keeps Locked's trash apart and restores into Locked when the old folder is gone", async () => {
  const { secret, file, lockedRoot, actor } = await lockedDrive();
  const open = { ...actor, lockedOpen: true };
  const cursor = await currentStorageChangeCursor(getDb());

  await service.trashFile({ ...open, fileId: file.id });
  await service.trashFolder({ ...open, folderId: secret.id });
  expect(await changesFor(actor.actorUserId, cursor)).toEqual([]);

  const namesIn = ({ items, files }: TrashListing) =>
    [
      ...items.map((item) => item.folder.name),
      ...files.map((item) => item.file.name),
    ].sort();
  expect(namesIn(await service.listTrashFolders(open))).toEqual([]);
  expect(
    namesIn(await service.listTrashFolders({ ...open, locked: true })),
  ).toEqual(["Secret", "plan.txt"]);
  await expect(
    service.listTrashFolders({ ...actor, locked: true }),
  ).rejects.toMatchObject({ code: "LOCKED" });

  await service.restoreFile({ ...open, fileId: file.id });
  expect(
    await db
      .selectFrom("File")
      .select(["folderId", "deletedAt"])
      .where("id", "=", file.id)
      .executeTakeFirstOrThrow(),
  ).toEqual({ folderId: lockedRoot.id, deletedAt: null });
});

it("keeps names out of the change feed when Locked's trash empties", async () => {
  const { secret, actor } = await lockedDrive();
  const id = actor.actorUserId;
  const inner = await db
    .insertInto("Folder")
    .values({ ownerUserId: id, name: "Diary", parentId: secret.id })
    .returningAll()
    .executeTakeFirstOrThrow();
  await mkdir(getStoragePath(`files/${id}/.staaash-locked/Secret/Diary`));
  await placeFile(
    id,
    inner.id,
    `files/${id}/.staaash-locked/Secret/Diary/day.txt`,
  );
  const open = { ...actor, lockedOpen: true };
  // Trashed on its own first, so purging Secret leaves Diary with no parent.
  await service.trashFolder({ ...open, folderId: inner.id });
  await service.trashFolder({ ...open, folderId: secret.id });
  const cursor = await currentStorageChangeCursor(getDb());

  const key = randomUUID();
  await clearTrash(open, key, { locked: true });
  // A closed browser learns nothing from replaying it.
  await expect(
    startClearTrash(actor, key, { locked: true }),
  ).rejects.toMatchObject({ code: "LOCKED" });

  expect(
    await countRows(
      db.selectFrom("Folder").where("id", "in", [inner.id, secret.id]),
    ),
  ).toBe(0);
  expect(await changesFor(id, cursor)).toEqual([]);
});

it("lets the owner clear a member's PIN, signs their browsers out, and they see when", async () => {
  const { user, session, call } = await lockedDrive();
  const device = await db
    .insertInto("Session")
    .values({
      userId: user.id,
      tokenHash: randomUUID(),
      expiresAt: new Date(Date.now() + 86_400_000),
      deviceName: "Laptop",
    })
    .returningAll()
    .executeTakeFirstOrThrow();
  const clearedAt = new Date();
  await lockedService.clearPin(randomUUID(), user.id, clearedAt);

  // Someone at an old open browser can't pick the new PIN.
  expect(await session()).toBeNull();
  expect(
    (await call("/api/locked/pin", "POST", { pin: "975310" })).status,
  ).toBe(401);
  expect(
    await db
      .selectFrom("Session")
      .select("revokedAt")
      .where("id", "=", device.id)
      .executeTakeFirstOrThrow(),
  ).toEqual({ revokedAt: null });
  // The files stay.
  expect(
    await countRows(db.selectFrom("File").where("ownerUserId", "=", user.id)),
  ).toBe(1);

  const { sessionToken } = await authService.createSession(user.id, {});
  const fresh = async () => (await getRequestSession(sessionToken))!;
  expect(await lockedService.state(await fresh())).toMatchObject({
    hasPin: false,
    open: false,
    clearedAt: clearedAt.toISOString(),
  });
  await lockedService.setPin(await fresh(), "975310");
  expect(await lockedService.state(await fresh())).toMatchObject({
    hasPin: true,
    open: true,
    clearedAt: null,
  });
});

it("resets the PIN after signing in again with the provider, once, in that browser only", async () => {
  const { user, session, call } = await lockedDrive();
  const identity = { issuer: "https://id.example.com", subject: user.id };
  await db
    .updateTable("User")
    .set({
      passwordHash: null,
      oidcIssuer: identity.issuer,
      oidcSubject: identity.subject,
    })
    .where("id", "=", user.id)
    .returning("id")
    .executeTakeFirstOrThrow();
  const { sessionToken: otherToken } = await authService.createSession(
    user.id,
    {},
  );
  const other = async () => (await getRequestSession(otherToken))!;
  const reset = (pin: string) =>
    call("/api/locked/pin/reset", "POST", { newPin: pin });

  expect(await (await reset("975310")).json()).toMatchObject({
    code: "LOCKED_SIGN_IN_FIRST",
  });
  await expect(
    lockedService.allowReset(await session(), { ...identity, subject: "x" }),
  ).rejects.toMatchObject({ code: "OIDC_OTHER_ACCOUNT" });

  await lockedService.allowReset(await session(), identity);
  expect(await lockedService.state(await session())).toMatchObject({
    resetReady: true,
  });
  expect(await lockedService.state(await other())).toMatchObject({
    resetReady: false,
  });
  expect((await reset("975310")).status).toBe(200);
  expect(await lockedService.state(await session())).toMatchObject({
    open: true,
    resetReady: false,
  });
  expect((await reset("135790")).status).toBe(403);

  const signedIn = new Date();
  await lockedService.allowReset(await session(), identity, signedIn);
  const late = new Date(signedIn.getTime() + 11 * 60_000);
  await expect(
    lockedService.resetPin(await session(), undefined, "135790", late),
  ).rejects.toMatchObject({ code: "LOCKED_SIGN_IN_FIRST" });
});

it("gives the sign-in window only with no password, and a new PIN ends it elsewhere", async () => {
  const { user, session } = await lockedDrive();
  const identity = { issuer: "https://id.example.com", subject: user.id };
  await db
    .updateTable("User")
    .set({ oidcIssuer: identity.issuer, oidcSubject: identity.subject })
    .where("id", "=", user.id)
    .returning("id")
    .executeTakeFirstOrThrow();
  await expect(
    lockedService.allowReset(await session(), identity),
  ).rejects.toMatchObject({ code: "OIDC_USE_PASSWORD" });

  await db
    .updateTable("User")
    .set({ passwordHash: null })
    .where("id", "=", user.id)
    .returning("id")
    .executeTakeFirstOrThrow();
  const { sessionToken: otherToken } = await authService.createSession(
    user.id,
    {},
  );
  const other = async () => (await getRequestSession(otherToken))!;
  await lockedService.allowReset(await other(), identity);
  await lockedService.changePin(await session(), PIN, "975310");
  expect(await lockedService.state(await other())).toMatchObject({
    resetReady: false,
  });
  await expect(
    lockedService.resetPin(await other(), undefined, "135790"),
  ).rejects.toMatchObject({ code: "LOCKED_SIGN_IN_FIRST" });
});

it("resets by signing in again while passwords are off, and by password once they are back on", async () => {
  const { user, session } = await lockedDrive();
  const identity = { issuer: "https://id.example.com", subject: user.id };
  await db
    .updateTable("User")
    .set({ oidcIssuer: identity.issuer, oidcSubject: identity.subject })
    .where("id", "=", user.id)
    .returning("id")
    .executeTakeFirstOrThrow();
  const before = env.oidc;
  const passwordLogin = (on: boolean) => {
    env.oidc = { providerName: "SSO", passwordLogin: on } as OidcEnv;
  };
  try {
    passwordLogin(false);
    expect(await lockedService.state(await session())).toMatchObject({
      resetWith: "sign-in",
    });
    await expect(
      lockedService.resetPin(await session(), PASSWORD, "975310"),
    ).rejects.toMatchObject({ code: "LOCKED_NO_PASSWORD" });
    await lockedService.allowReset(await session(), identity);
    await lockedService.resetPin(await session(), undefined, "975310");

    // An owner's way out when the provider can't do a fresh sign-in.
    passwordLogin(true);
    expect(await lockedService.state(await session())).toMatchObject({
      resetWith: "password",
    });
    await lockedService.resetPin(await session(), PASSWORD, "135790");
    await lockedService.lock(await session());
    await lockedService.unlock(await session(), "135790");
  } finally {
    env.oidc = before;
  }
});

it("never downloads a zip made before its file moved into Locked", async () => {
  const { user, root, lockedRoot, call } = await lockedDrive();
  const outside = await placeFile(
    user.id,
    root.id,
    `files/${user.id}/report.txt`,
  );
  const made = await call("/api/files/archives", "POST", {
    ids: [outside.id],
  });
  expect(made.status).toBe(200);
  const { archiveId } = (await made.json()) as { archiveId: string };
  // What the worker leaves behind once the zip is built.
  const storageKey = `archives/${archiveId}.zip`;
  await mkdir(getStoragePath("archives"), { recursive: true });
  await writeFile(getStoragePath(storageKey), "zip bytes");
  await db
    .updateTable("ZipArchive")
    .set({ status: "ready", storageKey, sizeBytes: 9n })
    .where("id", "=", archiveId)
    .returning("id")
    .executeTakeFirstOrThrow();
  const download = () => call(`/api/files/archives/${archiveId}/download`);
  expect((await download()).status).toBe(200);

  const started = await call("/api/files/move", "POST", {
    destinationFolderId: lockedRoot.id,
    items: [{ kind: "file", id: outside.id }],
  });
  expect(started.status).toBe(202);
  // Mid-move, it waits rather than race the move.
  expect((await download()).status).toBe(503);
  await recoverStorageMutations({
    storagePaths: storagePaths(),
    kinds: ["batch_move"],
  });
  expect((await download()).status).toBe(404);
});

it("never lets the owner clear their own PIN, even with no password", async () => {
  const { user } = await lockedDrive();
  await db
    .updateTable("User")
    .set({ passwordHash: null })
    .where("id", "=", user.id)
    .returning("id")
    .executeTakeFirstOrThrow();
  await expect(lockedService.clearPin(user.id, user.id)).rejects.toMatchObject({
    code: "LOCKED_OWN_PIN",
  });
  expect(await lockedService.hasPin(user.id)).toBe(true);
});

it("tells a backup which of its ids are now in Locked, and nothing about anyone else's", async () => {
  const mine = await lockedDrive();
  const theirs = await lockedDrive();
  const outside = await placeFile(
    mine.user.id,
    mine.root.id,
    `files/${mine.user.id}/outside.txt`,
  );
  const response = await mine.call("/api/sync/locked", "POST", {
    ids: [mine.secret.id, mine.file.id, outside.id, theirs.file.id, "missing"],
  });
  expect(response.status).toBe(200);
  expect(((await response.json()) as { ids: string[] }).ids.sort()).toEqual(
    [mine.secret.id, mine.file.id].sort(),
  );
});

/**
 * Every list, search, feed and admin page, read while Locked is closed,
 * leaves out what is inside it. A new list that forgets Locked fails here.
 */
it("never shows a Locked name or id outside Locked", async () => {
  const { user, root, lockedRoot, call, actor } = await lockedDrive();
  const tag = randomUUID().slice(0, 8);
  const hidden = (
    await service.createFolder({
      ...actor,
      lockedOpen: true,
      parentId: lockedRoot.id,
      name: `canary-folder-${tag}`,
    })
  ).folder;
  const file = await placeFile(
    user.id,
    hidden.id,
    `files/${user.id}/.staaash-locked/canary-folder-${tag}/canary-file-${tag}.txt`,
  );
  await placeFile(user.id, root.id, `files/${user.id}/visible-${tag}.txt`);
  expect((await call("/api/locked/lock", "POST")).status).toBe(200);

  const { token } = await createKey(user.id, {
    name: "Script",
    use: "script",
    readOnly: true,
    folderId: null,
    endsInDays: null,
  });
  const owner = await db
    .insertInto("User")
    .values({
      email: `${randomUUID()}@locked.test`,
      storageId: randomUUID(),
      isOwner: true,
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  await db
    .insertInto("UserPreference")
    .values({ userId: owner.id, onboardingCompletedAt: new Date() })
    .execute();
  const { sessionToken: ownerToken } = await authService.createSession(
    owner.id,
    {},
  );
  const as =
    (headers: Record<string, string>) => (path: string, body?: object) =>
      app.request(`http://localhost:3000${path}`, {
        method: body ? "POST" : "GET",
        headers: {
          host: "localhost:3000",
          origin: "http://localhost:3000",
          "content-type": "application/json",
          ...headers,
        },
        body: body && JSON.stringify(body),
      });
  const browser = (path: string, body?: object) =>
    call(path, body ? "POST" : "GET", body);
  const key = as({ authorization: `Bearer ${token}` });
  const admin = as({ cookie: `${SESSION_COOKIE_NAME}=${ownerToken}` });
  const list = { query: {} };
  const reads: [string, typeof browser, string, object?][] = [
    ["browser", browser, "/api/views/shell"],
    ["browser", browser, "/api/views/home"],
    ["browser", browser, "/api/views/files"],
    ["browser", browser, `/api/views/files/${root.id}`],
    ["browser", browser, `/api/views/files/${root.id}/batch`, list],
    ["browser", browser, `/api/views/files/${root.id}/selection`, list],
    ["browser", browser, "/api/views/recovered-notice"],
    ["browser", browser, "/api/views/settings"],
    ["browser", browser, "/api/views/favorites", list],
    ["browser", browser, "/api/views/recent/activity", list],
    ["browser", browser, "/api/views/recent/added", list],
    ["browser", browser, "/api/views/trash", list],
    ["browser", browser, "/api/views/shares/live", list],
    ["browser", browser, "/api/views/shares/off", list],
    ["browser", browser, `/api/views/search?q=${tag}`],
    ["browser", browser, `/api/search?q=${tag}`],
    ["browser", browser, "/api/search"],
    ["browser", browser, "/api/files/folders/tree"],
    ["browser", browser, "/api/files/move"],
    ["key", key, `/api/search?q=${tag}`],
    ["key", key, "/api/files/folders/tree"],
    ["key", key, "/api/files/move"],
    ["key", key, "/api/sync/snapshot"],
    ["key", key, "/api/sync/changes?after=0"],
    ["owner", admin, "/api/views/admin/overview"],
    ["owner", admin, "/api/views/admin/maintenance"],
    ["owner", admin, "/api/views/admin/users"],
    ["owner", admin, `/api/views/admin/users/${user.id}`],
    ["owner", admin, "/api/views/admin/jobs"],
  ];
  const secrets = [
    `canary-folder-${tag}`,
    `canary-file-${tag}`,
    hidden.id,
    file.id,
  ];
  let sawVisible = false;
  for (const [who, request, path, body] of reads) {
    const response = await request(path, body);
    const text = await response.text();
    expect(`${who} ${path} ${response.status}`).toBe(`${who} ${path} 200`);
    for (const secret of secrets) {
      expect(text.includes(secret), `${who} ${path} shows ${secret}`).toBe(
        false,
      );
    }
    sawVisible ||= text.includes(`visible-${tag}`);
  }
  // The crawl reads real lists, so the file outside Locked does show.
  expect(sawVisible).toBe(true);
});

it("shows a Locked file's older versions only while Locked is open", async () => {
  const { secret, file, actor } = await lockedDrive();
  await service.uploadFiles({
    ...actor,
    lockedOpen: true,
    folderId: secret.id,
    idempotencyKey: randomUUID(),
    items: [
      {
        clientKey: "plan",
        originalName: "plan.txt",
        conflictStrategy: "replace",
        file: new File(["newer plan"], "plan.txt"),
      },
    ],
  });

  const { versions } = await service.listFileVersions({
    ...actor,
    lockedOpen: true,
    fileId: file.id,
  });
  expect(versions).toHaveLength(1);
  await expect(
    service.listFileVersions({ ...actor, fileId: file.id }),
  ).rejects.toMatchObject({ code: "LOCKED" });
  await expect(
    service.deleteAllFileVersions({ ...actor, lockedOpen: false }),
  ).resolves.toEqual({ deletedCount: 0 });
});
