import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

import { getDb, sql } from "@staaash/db/client";
import {
  appendStorageChanges,
  currentStorageChangeCursor,
  pruneStorageChanges,
  readStorageChanges,
  readStorageSnapshotPage,
  StorageChangesExpiredError,
} from "@staaash/db/storage-changes";
import { beforeAll, expect, it } from "vite-plus/test";

import { recoverStorageMutations } from "../../worker/src/handlers/storage-mutation-recovery.js";
import { getWorkerStoragePaths } from "../../worker/src/storage-maintenance.js";
import {
  approveDevice,
  exchangeDeviceCode,
  issueWebSessionCode,
  redeemWebSessionCode,
} from "./auth/device";
import { authService } from "./auth/service";
import { signInBrowser } from "./auth/browser-session.test-helper";
import { createFilesService } from "./files/service";
import { app } from "./http/app";
import * as plain from "./plain-sql.test-helper";
import { getStoragePath } from "./storage";
import { countRows } from "./count-rows.test-helper";
import { createInstance, createOnboardedOwner } from "./plain-sql.test-helper";

const db = getDb();
const service = createFilesService();

beforeAll(() => createInstance());

const placeFile = async (
  ownerUserId: string,
  folderId: string,
  filePath: string,
  content: string,
) => {
  const storageKey = `files/${ownerUserId}/${filePath}`;
  const bytes = Buffer.from(content);
  await writeFile(getStoragePath(storageKey), bytes);
  return db
    .insertInto("File")
    .values({
      ownerUserId,
      folderId,
      originalName: path.posix.basename(filePath),
      storageKey,
      mimeType: "text/plain",
      sizeBytes: bytes.length,
      contentChecksum: createHash("sha256").update(bytes).digest("hex"),
    })
    .returningAll()
    .executeTakeFirstOrThrow();
};

const changesFor = async (ownerUserId: string, after = 0n) =>
  (await readStorageChanges(getDb(), { ownerUserId, after, limit: 100 }))
    .changes;

it("logs one change per top-level item, with paths, and pages by cursor", async () => {
  const { id: userId, rootId, actor } = await createOnboardedOwner();
  const other = await createOnboardedOwner();
  const start = await currentStorageChangeCursor(getDb());

  const docs = (
    await service.createFolder({ ...actor, parentId: rootId, name: "Docs" })
  ).folder;
  const inner = (
    await service.createFolder({ ...actor, parentId: docs.id, name: "Inner" })
  ).folder;
  await service.createFolder({
    ...other.actor,
    parentId: other.rootId,
    name: "Not mine",
  });
  const file = await placeFile(userId, inner.id, "Docs/Inner/a.txt", "hello");

  await service.renameFolder({ ...actor, folderId: docs.id, name: "Papers" });
  await service.moveFile({
    ...actor,
    fileId: file.id,
    destinationFolderId: rootId,
  });
  await service.trashFolder({ ...actor, folderId: docs.id });
  await service.restoreFolder({ ...actor, folderId: docs.id });

  const changes = await changesFor(userId, start);
  expect(
    changes.map(({ kind, itemType, path, previousPath }) => ({
      kind,
      itemType,
      path,
      previousPath,
    })),
  ).toEqual([
    { kind: "created", itemType: "folder", path: "Docs", previousPath: null },
    {
      kind: "created",
      itemType: "folder",
      path: "Docs/Inner",
      previousPath: null,
    },
    // The rename covers Inner and its file: no entries for them.
    { kind: "moved", itemType: "folder", path: "Papers", previousPath: "Docs" },
    {
      kind: "moved",
      itemType: "file",
      path: "a.txt",
      previousPath: "Papers/Inner/a.txt",
    },
    { kind: "trashed", itemType: "folder", path: "Papers", previousPath: null },
    {
      kind: "restored",
      itemType: "folder",
      path: "Papers",
      previousPath: null,
    },
  ]);
  expect(changes[3]).toMatchObject({
    parentId: rootId,
    previousParentId: inner.id,
    contentChecksum: file.contentChecksum,
    // One bump from the folder rename above it, one from the move.
    storageRevision: 2,
  });

  const first = await readStorageChanges(getDb(), {
    ownerUserId: userId,
    after: start,
    limit: 4,
  });
  expect(first.hasMore).toBe(true);
  const rest = await readStorageChanges(getDb(), {
    ownerUserId: userId,
    after: first.cursor,
    limit: 4,
  });
  expect(rest.hasMore).toBe(false);
  expect([...first.changes, ...rest.changes].map((c) => c.seq)).toEqual(
    changes.map((c) => c.seq),
  );

  const snapshot = await readStorageSnapshotPage(getDb(), {
    ownerUserId: userId,
    folderId: null,
    after: null,
    limit: 100,
  });
  expect(
    snapshot?.items.map(({ type, path }) => `${type}:${path}`).sort(),
  ).toEqual(["file:a.txt", "folder:Papers", "folder:Papers/Inner"]);
});

it("refuses a stale revision with the current item and bumps by one", async () => {
  const { id: userId, rootId, actor } = await createOnboardedOwner();
  const file = await placeFile(userId, rootId, "notes.txt", "v1");

  await expect(
    service.renameFile({
      ...actor,
      fileId: file.id,
      name: "renamed.txt",
      ifRevision: 3,
    }),
  ).rejects.toMatchObject({
    status: 409,
    code: "REVISION_MISMATCH",
    details: {
      id: file.id,
      storageRevision: 0,
      name: "notes.txt",
      parentId: rootId,
      contentChecksum: file.contentChecksum,
      size: 2,
    },
  });

  const renamed = await service.renameFile({
    ...actor,
    fileId: file.id,
    name: "renamed.txt",
    ifRevision: 0,
  });
  expect(renamed.file?.storageRevision).toBe(1);
  await expect(
    service.trashFile({ ...actor, fileId: file.id, ifRevision: 0 }),
  ).rejects.toMatchObject({ code: "REVISION_MISMATCH" });
  const { folder } = await service.createFolder({
    ...actor,
    parentId: rootId,
    name: "Old place",
  });
  await expect(
    service.moveFile({
      ...actor,
      fileId: file.id,
      destinationFolderId: folder.id,
      ifRevision: 0,
    }),
  ).rejects.toMatchObject({ code: "REVISION_MISMATCH" });
});

it("leaves the trash out of a new computer's first list", async () => {
  const { id: userId, rootId, actor } = await createOnboardedOwner();
  const old = await placeFile(userId, rootId, "old.txt", "old");
  await placeFile(userId, rootId, "live.txt", "live");
  await service.trashFile({ ...actor, fileId: old.id });

  const page = await readStorageSnapshotPage(getDb(), {
    ownerUserId: userId,
    folderId: null,
    after: null,
    limit: 100,
  });
  expect(page?.items.map(({ name }) => name)).toEqual(["live.txt"]);
});

it("replaces a small upload only for the file and revision the client saw", async () => {
  const { id: userId, rootId, actor } = await createOnboardedOwner();
  const original = await placeFile(userId, rootId, "notes.txt", "v1");
  const replace = (
    contents: string,
    ifFileId: string,
    idempotencyKey = `upload-${randomUUID()}`,
  ) =>
    service.uploadFiles({
      ...actor,
      folderId: rootId,
      idempotencyKey,
      items: [
        {
          clientKey: "file",
          originalName: "notes.txt",
          conflictStrategy: "replace",
          ifRevision: 0,
          ifFileId,
          file: new File([contents], "notes.txt"),
        },
      ],
    });

  // Same name and revision, but not the file the client planned to replace.
  await expect(replace("stale", randomUUID())).rejects.toMatchObject({
    code: "REVISION_MISMATCH",
    details: { id: original.id, storageRevision: 0 },
  });
  expect(
    await readFile(getStoragePath(`files/${userId}/notes.txt`), "utf8"),
  ).toBe("v1");

  const key = `upload-${randomUUID()}`;
  const result = await replace("v2", original.id, key);
  expect(result.uploadedFiles[0]).toMatchObject({
    id: original.id,
    storageRevision: 1,
  });
  expect(
    await readFile(getStoragePath(`files/${userId}/notes.txt`), "utf8"),
  ).toBe("v2");

  // A retry replays; the same key with another target is refused.
  await expect(replace("v2", original.id, key)).resolves.toMatchObject({
    uploadedFiles: [{ id: original.id, storageRevision: 1 }],
  });
  await expect(replace("v2", randomUUID(), key)).rejects.toMatchObject({
    code: "STORAGE_IDEMPOTENCY_KEY_REUSED",
  });
});

it("keeps mine: the file keeps its id and the old bytes become a version", async () => {
  const { id: userId, rootId, actor } = await createOnboardedOwner();
  const original = await placeFile(
    userId,
    rootId,
    "plan.txt",
    "server version",
  );
  const copy = await placeFile(
    userId,
    rootId,
    "plan (conflict, Laptop, 2026-12-04 10-30).txt",
    "my version",
  );
  const before = await currentStorageChangeCursor(getDb());

  await expect(
    service.keepMine({
      ...actor,
      fileId: original.id,
      conflictCopyId: copy.id,
      ifRevision: 5,
    }),
  ).rejects.toMatchObject({ code: "REVISION_MISMATCH" });

  await writeFile(getStoragePath(copy.storageKey), "MY version");
  await expect(
    service.keepMine({
      ...actor,
      fileId: original.id,
      conflictCopyId: copy.id,
      ifRevision: 0,
    }),
  ).rejects.toMatchObject({ code: "FILE_CONTENT_CHANGED" });
  await writeFile(getStoragePath(copy.storageKey), "my version");

  const result = await service.keepMine({
    ...actor,
    fileId: original.id,
    conflictCopyId: copy.id,
    ifRevision: 0,
    idempotencyKey: `keep-${randomUUID()}`,
  });
  expect(result.file).toMatchObject({
    id: original.id,
    name: "plan.txt",
    storageRevision: 1,
  });

  const kept = await db
    .selectFrom("File")
    .selectAll()
    .where("id", "=", original.id)
    .executeTakeFirstOrThrow();
  expect(kept.storageKey).toBe(original.storageKey);
  expect(kept.contentChecksum).toBe(copy.contentChecksum);
  expect(await readFile(getStoragePath(kept.storageKey), "utf8")).toBe(
    "my version",
  );

  await expect(
    db
      .selectFrom("File")
      .selectAll()
      .where("id", "=", copy.id)
      .executeTakeFirst(),
  ).resolves.toBeUndefined();
  const version = await db
    .selectFrom("FileVersion")
    .selectAll()
    .where("fileId", "=", original.id)
    .executeTakeFirstOrThrow();
  expect(version.contentChecksum).toBe(original.contentChecksum);
  expect(await readFile(getStoragePath(version.storageKey), "utf8")).toBe(
    "server version",
  );

  const changes = await changesFor(userId, before);
  expect(changes.map((c) => [c.kind, c.itemId])).toEqual(
    expect.arrayContaining([
      ["updated", original.id],
      ["deleted", copy.id],
    ]),
  );
  expect(changes).toHaveLength(2);
});

it("keeps mine and the older versions of the conflict copy", async () => {
  const { id: userId, rootId, actor } = await createOnboardedOwner();
  const original = await placeFile(userId, rootId, "plan.txt", "server");
  const name = "plan (conflict, Laptop, 2026-12-04 10-30).txt";
  const copy = await placeFile(userId, rootId, name, "older copy");
  await service.uploadFiles({
    ...actor,
    folderId: rootId,
    idempotencyKey: randomUUID(),
    items: [
      {
        clientKey: "copy",
        originalName: name,
        conflictStrategy: "replace",
        file: new File(["mine"], name),
      },
    ],
  });

  await service.keepMine({
    ...actor,
    fileId: original.id,
    conflictCopyId: copy.id,
    ifRevision: 0,
  });

  const versions = await db
    .selectFrom("FileVersion")
    .select("storageKey")
    .where("fileId", "=", original.id)
    .execute();
  const texts = await Promise.all(
    versions.map(({ storageKey }) =>
      readFile(getStoragePath(storageKey), "utf8"),
    ),
  );
  expect(texts.sort()).toEqual(["older copy", "server"]);
});

it("keeps mine only with a conflict copy beside the original", async () => {
  const { id: userId, rootId, actor } = await createOnboardedOwner();
  const original = await placeFile(
    userId,
    rootId,
    "report.txt",
    "server version",
  );
  const elsewhere = await db
    .insertInto("Folder")
    .values({ ownerUserId: userId, parentId: rootId, name: "Elsewhere" })
    .returningAll()
    .executeTakeFirstOrThrow();
  await mkdir(getStoragePath(`files/${userId}/Elsewhere`));
  const unrelated = await placeFile(
    userId,
    elsewhere.id,
    "Elsewhere/other.txt",
    "another file",
  );

  // Beside the original, but not named as its conflict copy.
  const neighbour = await placeFile(
    userId,
    rootId,
    "budget.xlsx",
    "another file",
  );

  for (const wrong of [unrelated, neighbour]) {
    await expect(
      service.keepMine({
        ...actor,
        fileId: original.id,
        conflictCopyId: wrong.id,
        ifRevision: 0,
        idempotencyKey: `keep-${randomUUID()}`,
      }),
    ).rejects.toMatchObject({ code: "FILE_NOT_FOUND" });
    await expect(
      db
        .selectFrom("File")
        .selectAll()
        .where("id", "=", wrong.id)
        .executeTakeFirst(),
    ).resolves.toBeDefined();
  }
});

it("answers a retry of a finished change with the item as it is now", async () => {
  const { id: userId, rootId, actor } = await createOnboardedOwner();
  const original = await placeFile(userId, rootId, "draft.txt", "server");
  const copy = await placeFile(
    userId,
    rootId,
    "Draft (conflict, Laptop, 2026-12-04 10-30 2).TXT",
    "mine",
  );
  const keepKey = `keep-${randomUUID()}`;
  const keep = {
    ...actor,
    fileId: original.id,
    conflictCopyId: copy.id,
    ifRevision: 0,
    idempotencyKey: keepKey,
  };
  await service.keepMine(keep);
  // Worker recovery finishes the journal without saving the web reply.
  await db
    .updateTable("StorageMutation")
    .set({ resultJson: null })
    .where("idempotencyKey", "=", keepKey)
    .returning("id")
    .executeTakeFirstOrThrow();
  const cursor = await currentStorageChangeCursor(getDb());
  expect((await service.keepMine(keep)).file).toMatchObject({
    id: original.id,
    storageRevision: 1,
  });
  expect(await changesFor(userId, cursor)).toEqual([]);

  const renameKey = `rename-${randomUUID()}`;
  const rename = {
    ...actor,
    fileId: original.id,
    name: "final.txt",
    idempotencyKey: renameKey,
  };
  await service.renameFile(rename);
  expect((await service.renameFile(rename)).file).toMatchObject({
    name: "final.txt",
    storageRevision: 2,
  });
});

it("logs an update when a file is replaced by the same bytes", async () => {
  const { id: userId, rootId, actor } = await createOnboardedOwner();
  const upload = (clientModifiedAt: Date) =>
    service.uploadFiles({
      ...actor,
      folderId: rootId,
      idempotencyKey: randomUUID(),
      items: [
        {
          clientKey: randomUUID(),
          originalName: "same.txt",
          conflictStrategy: "replace",
          clientModifiedAt,
          file: new File(["same bytes"], "same.txt", { type: "text/plain" }),
        },
      ],
    });
  const [created] = (await upload(new Date("2020-01-02T03:04:05Z")))
    .uploadedFiles;
  const cursor = await currentStorageChangeCursor(getDb());
  const [replaced] = (await upload(new Date("2024-08-09T10:11:12Z")))
    .uploadedFiles;
  expect(replaced).toMatchObject({ id: created!.id, storageRevision: 1 });
  expect(await changesFor(userId, cursor)).toMatchObject([
    {
      kind: "updated",
      itemId: created!.id,
      storageRevision: 1,
      clientModifiedAt: new Date("2024-08-09T10:11:12Z"),
    },
  ]);

  // Also when nothing but the revision is new.
  const again = await currentStorageChangeCursor(getDb());
  await upload(new Date("2024-08-09T10:11:12Z"));
  expect(await changesFor(userId, again)).toMatchObject([
    { kind: "updated", itemId: created!.id, storageRevision: 2 },
  ]);
});

const recordChange = (ownerUserId: string) =>
  db
    .insertInto("StorageChange")
    .values({
      ownerUserId,
      kind: "created",
      itemType: "folder",
      itemId: randomUUID(),
      path: "kept",
      name: "kept",
      storageRevision: 0,
    })
    .returningAll()
    .executeTakeFirstOrThrow();

it("answers 410 once the cursor is older than the kept log", async () => {
  const { id: userId } = await createOnboardedOwner();
  await db
    .updateTable("StorageChange")
    .set({ createdAt: new Date(Date.now() - 100 * 86_400_000) })
    .execute();
  const kept = await recordChange(userId);
  await pruneStorageChanges(getDb());
  await expect(
    readStorageChanges(getDb(), { ownerUserId: userId, after: 0n, limit: 10 }),
  ).rejects.toBeInstanceOf(StorageChangesExpiredError);
  // One change before the oldest kept one is already too late.
  await expect(
    readStorageChanges(getDb(), {
      ownerUserId: userId,
      after: kept.seq - 2n,
      limit: 10,
    }),
  ).rejects.toBeInstanceOf(StorageChangesExpiredError);
  const fromEdge = await readStorageChanges(getDb(), {
    ownerUserId: userId,
    after: kept.seq - 1n,
    limit: 10,
  });
  expect(fromEdge.changes.map((c) => c.path)).toEqual(["kept"]);
});

it("answers 410 when the client cursor is ahead of the current log", async () => {
  const { id: userId } = await createOnboardedOwner();
  await recordChange(userId);
  const { headers: signedIn } = await signInBrowser(userId);
  const after = (await currentStorageChangeCursor(getDb())) + 1n;
  const response = await app.request(
    `http://localhost:3000/api/sync/changes?after=${after}`,
    {
      headers: {
        ...signedIn,
      },
    },
  );

  expect(response.status).toBe(410);
  expect(await response.json()).toMatchObject({
    code: "CHANGES_EXPIRED",
    details: { restored: true },
  });
});

it("tells a cursor from before a restore from one that is only old", async () => {
  const { id: userId } = await createOnboardedOwner();
  await recordChange(userId);
  const read = (after: bigint) =>
    readStorageChanges(getDb(), { ownerUserId: userId, after, limit: 10 });
  const before = await currentStorageChangeCursor(getDb());
  await db.deleteFrom("StorageChange").execute();
  // Quiet for so long that the whole log was pruned.
  await expect(read(before)).rejects.toMatchObject({ restored: false });
  const startAt = (changesStartAt: bigint) =>
    db.updateTable("Instance").set({ changesStartAt }).execute();
  await sql`SELECT setval('"StorageChange_seq_seq"', ${before + 9n})`.execute(
    db,
  );
  await startAt(before + 9n);
  try {
    await expect(read(before)).rejects.toMatchObject({ restored: true });
    expect((await read(before + 9n)).cursor).toBe(before + 9n);
  } finally {
    await startAt(0n);
  }
});

/** A big upload whose bytes all arrived, ready to be saved. */
const sendWholeUpload = async () => {
  const { id: userId, rootId } = await createOnboardedOwner();
  const { headers: signedIn } = await signInBrowser(userId);
  const call = (
    path: string,
    method: string,
    body?: BodyInit,
    type = "application/json",
    extra = {},
  ) =>
    app.request(`http://localhost:3000${path}`, {
      method,
      headers: {
        ...signedIn,
        "content-type": type,
        ...extra,
      },
      body,
    });
  const bytes = Buffer.from("finished once");
  const expectedChecksum = createHash("sha256").update(bytes).digest("hex");
  const created = await call(
    "/api/uploads/sessions",
    "POST",
    JSON.stringify({
      folderId: rootId,
      originalName: "once.txt",
      mimeType: "text/plain",
      totalSizeBytes: bytes.length,
    }),
  );
  expect(created.status, await created.clone().text()).toBe(201);
  const { id } = (await created.json()) as { id: string };
  const chunk = await call(
    `/api/uploads/sessions/${id}`,
    "PATCH",
    bytes,
    "application/octet-stream",
    { "content-range": `bytes 0-${bytes.length - 1}/${bytes.length}` },
  );
  expect(chunk.status, await chunk.clone().text()).toBe(200);
  return {
    userId,
    rootId,
    complete: (checksum = expectedChecksum) =>
      call(
        `/api/uploads/sessions/${id}/complete`,
        "POST",
        JSON.stringify({ expectedChecksum: checksum }),
      ),
    savedFiles: () =>
      countRows(
        db
          .selectFrom("File")
          .where("ownerUserId", "=", userId)
          .where("deletedAt", "is", null),
      ),
  };
};

it("answers a repeated upload completion with the finished file", async () => {
  const { complete, savedFiles } = await sendWholeUpload();
  const first = await complete();
  expect(first.status, await first.clone().text()).toBe(201);
  const file = (await first.json()) as { id: string };

  const again = await complete();
  expect(again.status, await again.clone().text()).toBe(201);
  expect(await again.json()).toMatchObject({ id: file.id });
  expect((await complete("0".repeat(64))).status).toBe(400);
  expect(await savedFiles()).toBe(1);
});

it("saves a big upload once the change that holds its folder ends", async () => {
  const { userId, rootId, complete, savedFiles } = await sendWholeUpload();
  const holder = await plain.insert("StorageMutation", {
    kind: "folder_rename",
    status: "running",
    ownerUserId: userId,
    intentJson: {},
  });
  await plain.insert("StorageMutationEntity", {
    mutationId: holder.id,
    entityType: "folder",
    entityId: rootId,
    preRevision: 0,
    postRevision: 1,
  });

  const busy = await complete();
  expect(busy.status, await busy.clone().text()).toBe(503);
  expect(busy.headers.get("retry-after")).toBe("1");
  expect(await savedFiles()).toBe(0);

  await plain.sql(`DELETE FROM "StorageMutation" WHERE id = $1`, [holder.id]);
  const saved = await complete();
  expect(saved.status, await saved.clone().text()).toBe(201);
  expect(await savedFiles()).toBe(1);
});

it("finishes an upload that was written down but not started", async () => {
  const { userId, complete, savedFiles } = await sendWholeUpload();
  await plain.sql(`CREATE FUNCTION slow_claim() RETURNS trigger LANGUAGE plpgsql
    AS $$ BEGIN RAISE EXCEPTION 'too slow' USING ERRCODE = '57014'; END $$`);
  await plain.sql(`CREATE TRIGGER slow_claim BEFORE UPDATE ON "StorageMutation"
    FOR EACH ROW WHEN (NEW."ownerUserId" = '${userId}' AND NEW.status = 'running')
    EXECUTE FUNCTION slow_claim()`);
  try {
    const unsure = await complete();
    expect(unsure.status, await unsure.clone().text()).toBe(503);
    expect(unsure.headers.get("retry-after")).toBe("1");
  } finally {
    await plain.sql(`DROP FUNCTION slow_claim() CASCADE`);
  }
  await plain.sql(
    `UPDATE "StorageMutation" SET "nextAttemptAt" = to_timestamp(0) WHERE "ownerUserId" = $1`,
    [userId],
  );
  await recoverStorageMutations({ storagePaths: getWorkerStoragePaths() });

  const saved = await complete();
  expect(saved.status, await saved.clone().text()).toBe(201);
  expect(await savedFiles()).toBe(1);
  expect(
    await plain.rows(
      "StorageMutation",
      `"ownerUserId" = $1 AND status = 'recovery_required'`,
      [userId],
    ),
  ).toEqual([]);
});

const pkce = () => {
  const verifier = randomBytes(32).toString("base64url");
  return {
    verifier,
    challenge: createHash("sha256").update(verifier).digest("base64url"),
  };
};

it("signs a device in with PKCE, tags its changes, and revokes its window with it", async () => {
  const { id: userId, rootId } = await createOnboardedOwner();
  const { verifier, challenge } = pkce();
  const redirectUri = "http://127.0.0.1:53682/callback";

  await expect(
    approveDevice({
      userId: userId,
      redirectUri: "https://evil.example/cb",
      codeChallenge: challenge,
      deviceName: "Laptop",
    }),
  ).rejects.toMatchObject({ code: "DEVICE_REQUEST_INVALID" });

  const { redirectUrl } = await approveDevice({
    userId: userId,
    redirectUri,
    codeChallenge: challenge,
    deviceName: "Laptop",
  });
  const code = new URL(redirectUrl).searchParams.get("code")!;
  await expect(
    exchangeDeviceCode(
      { code, codeVerifier: pkce().verifier, redirectUri },
      {},
    ),
  ).rejects.toMatchObject({ code: "DEVICE_CODE_INVALID" });
  // A wrong verifier still uses the code up.
  await expect(
    exchangeDeviceCode({ code, codeVerifier: verifier, redirectUri }, {}),
  ).rejects.toMatchObject({ code: "DEVICE_CODE_INVALID" });

  const again = pkce();
  const second = await approveDevice({
    userId: userId,
    redirectUri,
    codeChallenge: again.challenge,
    deviceName: "Laptop",
  });
  const device = await exchangeDeviceCode(
    {
      code: new URL(second.redirectUrl).searchParams.get("code")!,
      codeVerifier: again.verifier,
      redirectUri,
    },
    {},
  );
  expect(device.session.deviceName).toBe("Laptop");
  const bearer = {
    authorization: `Bearer ${device.sessionToken}`,
    "x-staaash-client": "2.2.0",
  };
  const cursor = await currentStorageChangeCursor(getDb());

  // A cross-site Origin does not matter for a header token.
  const created = await app.request("/api/files/folders", {
    method: "POST",
    headers: {
      ...bearer,
      origin: "https://elsewhere.example",
      "content-type": "application/json",
      "idempotency-key": randomUUID(),
    },
    body: JSON.stringify({ parentId: rootId, name: "From laptop" }),
  });
  expect(created.status, await created.clone().text()).toBe(201);
  const feed = await app.request(`/api/sync/changes?after=${cursor}`, {
    headers: bearer,
  });
  const body = (await feed.json()) as {
    error?: string;
    changes: Array<{ path: string; originDeviceId: string | null }>;
  };
  expect(feed.status, body.error).toBe(200);
  expect(body.changes.at(-1)).toMatchObject({
    path: "From laptop",
    originDeviceId: device.session.id,
  });

  const admin = await app.request("/api/admin/integrity", { headers: bearer });
  expect(admin.status).toBe(403);

  const statusOf = async (path: string) =>
    (await app.request(path, { headers: bearer })).status;
  // Its position is from before a restore. An app that does not know what that
  // means has to update first.
  const ahead = "/api/sync/changes?after=9223372036854775807";
  const oldestApp = async () =>
    (await (await app.request("/api/version")).json()).minClientVersion;
  expect(await oldestApp()).toBe("2.2.0");
  expect(await statusOf(ahead)).toBe(426);
  // The app asks this next, and says "update" only when it is above its own.
  expect(await oldestApp()).toBe("2.3.0");
  expect(
    (
      await app.request(ahead, {
        headers: { ...bearer, "x-staaash-client": "2.3.0" },
      })
    ).status,
  ).toBe(410);
  expect(await statusOf("/api/sync/changes?after=9223372036854775808")).toBe(
    400,
  );
  expect(await statusOf("/api/sync/snapshot?cursor=folder:a%00b")).toBe(400);

  const { code: webCode } = await issueWebSessionCode({
    id: device.session.id,
    userId: userId,
  });
  const window = await redeemWebSessionCode(webCode, {});
  await expect(redeemWebSessionCode(webCode, {})).rejects.toMatchObject({
    code: "DEVICE_CODE_INVALID",
  });
  expect(await authService.getSession(window.sessionToken)).not.toBeNull();

  const events = await app.request("/api/sync/events", { headers: bearer });
  const stream = events.body!.getReader();
  expect((await stream.read()).done).toBe(false);

  await authService.revokeOwnSessions(
    userId,
    { id: "another-browser", deviceSessionId: null },
    device.session.id,
  );
  // The next change closes the open stream instead of reaching the device.
  await service.createFolder({
    actorUserId: userId,
    parentId: rootId,
    name: "After sign-out",
  });
  expect(await stream.read()).toMatchObject({ done: true });
  expect(await authService.getSession(device.sessionToken)).toBeNull();
  expect(await authService.getSession(window.sessionToken)).toBeNull();
  const after = await app.request(`/api/sync/changes?after=${cursor}`, {
    headers: bearer,
  });
  expect(after.status).toBe(401);
});

it("logs more changes at once than one statement can hold", async () => {
  const owner = await plain.createOnboardedOwner();
  const mutation = await plain.insert("StorageMutation", {
    ownerUserId: owner.id,
    kind: "test",
    status: "running",
    intentJson: {},
  });
  const count = 5_000;
  const gone = Array.from({ length: count }, (_, index) => ({
    type: "file" as const,
    id: `gone-${index}`,
    locked: false,
    parentId: owner.rootId,
    name: `${index}.txt`,
    path: `${index}.txt`,
    deletedAt: null,
    sizeBytes: 1n,
    contentChecksum: null,
    storageRevision: 0,
    clientModifiedAt: null,
  }));
  await getDb()
    .transaction()
    .execute((tx) =>
      appendStorageChanges(tx, {
        mutationId: mutation.id,
        ownerUserId: owner.id,
        before: new Map(gone.map((item) => [`file:${item.id}`, item])),
      }),
    );
  const saved = await plain.sql<{ itemId: string }>(
    `SELECT "itemId" FROM "StorageChange" WHERE "ownerUserId" = $1 ORDER BY seq`,
    [owner.id],
  );
  expect(saved.map(({ itemId }) => itemId)).toEqual(gone.map(({ id }) => id));
});
