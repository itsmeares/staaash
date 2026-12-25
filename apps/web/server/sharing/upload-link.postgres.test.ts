import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";

import { getDb } from "@staaash/db/client";
import { StorageMutationConflictError } from "@staaash/db/storage-mutations";
import { beforeAll, expect, it, vi } from "vite-plus/test";

import { FilesError } from "@/server/files/errors";
import { clearTrash } from "@/server/files/clear-trash";
import { filesService } from "@/server/files/service";
import { app } from "@/server/http/app";
import { getStoragePath } from "@/server/storage";

import { sharingRepository } from "./repository";
import { createSharingService, sharingService } from "./service";
import { countRows } from "../count-rows.test-helper";

const db = getDb();
const json = { "content-type": "application/json" };

beforeAll(async () => {
  await db
    .insertInto("Instance")
    .values({
      id: "singleton",
      name: "Upload link test",
      storageProtocolVersion: 2,
    })
    .onConflict((conflict) =>
      conflict.column("id").doUpdateSet({ storageProtocolVersion: 2 }),
    )
    .execute();
  // Other files in this run leave tight upload limits behind.
  await db.deleteFrom("SystemSettings").execute();
  await db.insertInto("SystemSettings").values({ id: "singleton" }).execute();
});

const setup = async (settings: {
  senderName?: "off" | "optional" | "required";
  uploadLimitBytes?: number | null;
}) => {
  const id = randomUUID();
  const owner = await db
    .insertInto("User")
    .values({
      id,
      email: `${id}@upload-link.test`,
      storageId: id,
      passwordHash: "test-only",
    })
    .returningAll()
    .executeTakeFirstOrThrow();
  const root = await db
    .insertInto("Folder")
    .values({ ownerUserId: owner.id, name: "Files", isFilesRoot: true })
    .returningAll()
    .executeTakeFirstOrThrow();
  const inbox = await db
    .insertInto("Folder")
    .values({ ownerUserId: owner.id, name: "Inbox", parentId: root.id })
    .returningAll()
    .executeTakeFirstOrThrow();
  await mkdir(getStoragePath(`files/${owner.storageId}/Inbox`), {
    recursive: true,
  });
  const { token, share } = await sharingService.createOrReissueShare({
    actorUserId: owner.id,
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
  bytes = Buffer.from(`${name} ${randomUUID()}`),
) => {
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
  db
    .selectFrom("File")
    .selectAll()
    .where("folderId", "=", folderId)
    .where("deletedAt", "is", null)
    .orderBy("createdAt")
    .execute();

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
  const senderFolder = await db
    .selectFrom("Folder")
    .selectAll()
    .where("id", "=", folderId)
    .executeTakeFirstOrThrow();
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

  const link = await db
    .selectFrom("ShareLink")
    .selectAll()
    .where("id", "=", shareId)
    .executeTakeFirstOrThrow();
  expect(link.receivedFiles).toBe(2);
  expect(link.receivedBytes).toBe(
    BigInt(first.bytes.length + second.bytes.length),
  );
  expect(link.lastReceivedAt).not.toBeNull();
});

it("adds a file beside a lost one, even with the content it lost", async () => {
  const { inbox, token } = await setup({ senderName: "off" });
  const { bytes } = await send(token, inbox.id, "quote.txt");
  await db
    .updateTable("File")
    .set({ storageStatus: "missing", storageMissingAt: new Date() })
    .where("folderId", "=", inbox.id)
    .execute();

  const again = await send(token, inbox.id, "quote.txt", undefined, bytes);

  expect(again.done.status).toBe(201);
  expect(await filesIn(inbox.id)).toMatchObject([
    { originalName: "quote.txt", storageStatus: "missing" },
    { originalName: "quote (1).txt", storageStatus: "available" },
  ]);
});

it("gives a sent folder a free name instead of merging it", async () => {
  const { owner, inbox, token } = await setup({ senderName: "off" });
  await db
    .insertInto("Folder")
    .values({ ownerUserId: owner.id, name: "Scans", parentId: inbox.id })
    .execute();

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
  const top = await db
    .selectFrom("Folder")
    .selectAll()
    .where("id", "=", folders[0]!.folderId)
    .executeTakeFirstOrThrow();
  expect(top.parentId).toBe(inbox.id);
  expect(top.name).not.toBe("Scans");
  const nested = await db
    .selectFrom("Folder")
    .selectAll()
    .where("id", "=", folders[1]!.folderId)
    .executeTakeFirstOrThrow();
  expect(nested).toMatchObject({ name: "2026", parentId: top.id });
});

it("gives a retried prepare the folders its first try made", async () => {
  const { owner, inbox, token } = await setup({ senderName: "off" });
  await db
    .insertInto("Folder")
    .values({ ownerUserId: owner.id, name: "Scans", parentId: inbox.id })
    .execute();
  const prepareWith = async (key: string) => {
    const response = await app.request(`/s/${token}/uploads/prepare`, {
      method: "POST",
      headers: { ...json, "idempotency-key": key },
      body: JSON.stringify({ paths: ["Scans", "Scans/2026"] }),
    });
    expect(response.status).toBe(200);
    return ((await response.json()) as { folders: unknown[] }).folders;
  };

  const first = await prepareWith("lost-reply");
  expect(await prepareWith("lost-reply")).toEqual(first);
  const sent = await db
    .selectFrom("Folder")
    .selectAll()
    .where("parentId", "=", inbox.id)
    .orderBy("name")
    .execute();
  expect(sent.map(({ name }) => name)).toEqual(["Scans", "Scans (1)"]);

  expect(await prepareWith("another-send")).not.toEqual(first);
  expect(
    await countRows(db.selectFrom("Folder").where("parentId", "=", inbox.id)),
  ).toBe(3);

  // The owner deletes it for good before the visitor's last retry.
  const actor = { actorUserId: owner.id };
  await filesService.trashFolder({ ...actor, folderId: sent[1]!.id });
  await clearTrash(actor, randomUUID());
  expect(await prepareWith("lost-reply")).toHaveLength(2);
});

it("gives a prepare retried while the first still runs one set of folders", async () => {
  const { inbox, token } = await setup({ senderName: "off" });
  const createFolder = filesService.createFolder.bind(filesService);
  const prepare = () =>
    app.request(`/s/${token}/uploads/prepare`, {
      method: "POST",
      headers: { ...json, "idempotency-key": "slow-reply" },
      body: JSON.stringify({ paths: ["Scans"] }),
    });

  // This try looked for the key, then the first try made the folder.
  const spy = vi
    .spyOn(filesService, "createFolder")
    .mockImplementationOnce(async (input) => {
      await createFolder(input);
      throw new FilesError("FOLDER_NAME_CONFLICT");
    });
  try {
    expect((await prepare()).status).toBe(200);
    // This try found the first try's record before it finished.
    spy.mockRejectedValueOnce(
      new StorageMutationConflictError("STORAGE_MUTATION_RECOVERING"),
    );
    const busy = await prepare();
    expect(busy.status).toBe(503);
    expect(busy.headers.get("retry-after")).not.toBeNull();
  } finally {
    spy.mockRestore();
  }

  const sent = await db
    .selectFrom("Folder")
    .selectAll()
    .where("parentId", "=", inbox.id)
    .execute();
  expect(sent.map(({ name }) => name)).toEqual(["Scans"]);
});

it("gives a retried start the same upload and holds the link's room once", async () => {
  const { owner, root, inbox, token } = await setup({ uploadLimitBytes: 100 });
  const startWith = (
    key: string,
    size = 80,
    link = { token, folderId: inbox.id },
  ) =>
    app.request(`/s/${link.token}/uploads`, {
      method: "POST",
      headers: { ...json, "idempotency-key": key },
      body: JSON.stringify({
        folderId: link.folderId,
        originalName: "retry.txt",
        mimeType: "text/plain",
        totalSizeBytes: size,
      }),
    });

  const first = await startWith("lost-reply");
  expect(first.status).toBe(201);
  const { id } = (await first.json()) as { id: string };
  const again = await startWith("lost-reply");
  expect(again.status).toBe(201);
  expect(((await again.json()) as { id: string }).id).toBe(id);
  expect((await startWith("another-file", 30)).status).toBe(413);

  const reused = await startWith("lost-reply", 81);
  expect(reused.status).toBe(409);
  expect(await reused.json()).toMatchObject({
    code: "STORAGE_IDEMPOTENCY_KEY_REUSED",
  });

  // The same key through another of the owner's links is another upload.
  const drop = await db
    .insertInto("Folder")
    .values({ ownerUserId: owner.id, name: "Drop", parentId: root.id })
    .returningAll()
    .executeTakeFirstOrThrow();
  await mkdir(getStoragePath(`files/${owner.storageId}/Drop`), {
    recursive: true,
  });
  const { token: otherToken } = await sharingService.createOrReissueShare({
    actorUserId: owner.id,
    targetType: "folder",
    folderId: drop.id,
    access: "upload",
  });
  const other = await startWith("lost-reply", 80, {
    token: otherToken,
    folderId: drop.id,
  });
  expect(other.status).toBe(201);
  expect(((await other.json()) as { id: string }).id).not.toBe(id);
});

it("shows a visitor nothing that is in the folder", async () => {
  const { owner, inbox, token } = await setup({});
  const kept = await db
    .insertInto("File")
    .values({
      ownerUserId: owner.id,
      folderId: inbox.id,
      originalName: "private.txt",
      storageKey: `files/${owner.storageId}/Inbox/private.txt`,
      mimeType: "text/plain",
      sizeBytes: 1,
    })
    .returningAll()
    .executeTakeFirstOrThrow();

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
    shareId,
  });
  expect((await prepare(token, null)).status).toBeGreaterThanOrEqual(400);
  expect((await start(token, folderId, "late.txt", 1)).status).toBe(
    (await prepare(token, null)).status,
  );
});

it("tells a visitor the link's owner is out of storage, not them", async () => {
  const { owner, token } = await setup({});
  const { folderId } = (await (await prepare(token, null)).json()) as {
    folderId: string;
  };
  await db
    .updateTable("User")
    .set({ storageLimitBytes: 10n })
    .where("id", "=", owner.id)
    .returning("id")
    .executeTakeFirstOrThrow();

  const refused = await start(token, folderId, "big.txt", 11);
  expect(refused.status).toBe(413);
  expect(await refused.json()).toEqual({
    error: "The person who shared this link is out of storage. Let them know.",
    code: "USER_STORAGE_QUOTA_EXCEEDED",
  });
});

const addLink = async (
  { owner, inbox }: { owner: { id: string }; inbox: { id: string } },
  settings: Partial<
    Parameters<typeof sharingService.createOrReissueShare>[0]
  > = {},
) =>
  sharingService.createOrReissueShare({
    actorUserId: owner.id,
    targetType: "folder",
    folderId: inbox.id,
    addLink: true,
    ...settings,
  });

type FolderView = {
  resolution: {
    kind: string;
    share: { upload: { senderName: string; note: string | null } | null };
    listing: {
      currentFolder: { id: string };
      files: Array<{ id: string; name: string }>;
    };
  };
};

it("shows the folder and takes files into the open subfolder on one link", async () => {
  const base = await setup({});
  const { owner, root, inbox } = base;
  const { token, share } = await addLink(base, {
    access: "view_upload",
    uploadNote: "Drawings, please",
  });
  const plans = await db
    .insertInto("Folder")
    .values({ ownerUserId: owner.id, name: "Plans", parentId: inbox.id })
    .returningAll()
    .executeTakeFirstOrThrow();
  await mkdir(getStoragePath(`files/${owner.storageId}/Inbox/Plans`), {
    recursive: true,
  });

  const prepared = await post(`/s/${token}/uploads/prepare`, {
    folderId: plans.id,
  });
  expect(await prepared.json()).toEqual({ folderId: plans.id, folders: [] });
  const { done, bytes } = await send(token, plans.id, "hall.txt");
  expect(done.status).toBe(201);

  const view = async (path: string) =>
    (await (await app.request(`/s/${token}/view${path}`)).json()) as FolderView;
  const { resolution } = await view(`?folderId=${plans.id}`);
  expect(resolution).toMatchObject({
    kind: "folder",
    share: { upload: { senderName: "off", note: "Drawings, please" } },
    listing: { files: [{ name: "hall.txt" }] },
  });
  // The file's own address opens the folder it is in.
  const [file] = resolution.listing.files;
  expect(
    (await view(`/files/${file!.id}`)).resolution.listing.currentFolder.id,
  ).toBe(plans.id);
  const read = await app.request(`/s/${token}/files/${file!.id}/content`);
  expect(Buffer.from(await read.arrayBuffer())).toEqual(bytes);
  expect(
    await db
      .selectFrom("ShareLink")
      .selectAll()
      .where("id", "=", share.id)
      .executeTakeFirstOrThrow(),
  ).toMatchObject({ receivedFiles: 1 });

  // Nothing outside the shared folder, and nothing beyond adding files.
  const outside = await post(`/s/${token}/uploads/prepare`, {
    folderId: root.id,
    paths: ["Sneaky"],
  });
  expect(outside.status).toBe(403);
  expect(
    await countRows(db.selectFrom("Folder").where("name", "=", "Sneaky")),
  ).toBe(0);
});

it("keeps a folder's other links when one is added, replaced or turned off", async () => {
  const base = await setup({});
  const works = async (token: string) =>
    (await app.request(`/s/${token}/view`))
      .json()
      .then((body: { kind: string }) => body.kind === "share");
  const added = await addLink(base, { label: "Anna" });
  expect([await works(base.token), await works(added.token)]).toEqual([
    true,
    true,
  ]);

  // A script that makes a link the old way still gets a fresh one in place of
  // the newest, and never piles up open links.
  const replaced = await addLink(base, { addLink: false });
  expect(replaced.share).toMatchObject({ id: added.share.id, label: "Anna" });
  expect([
    await works(base.token),
    await works(added.token),
    await works(replaced.token),
  ]).toEqual([true, false, true]);

  await sharingService.revokeShare({
    actorUserId: base.owner.id,
    shareId: replaced.share.id,
  });
  expect([await works(base.token), await works(replaced.token)]).toEqual([
    true,
    false,
  ]);
});

it("makes one link when two old scripts create the first one at once", async () => {
  const { owner, root } = await setup({});
  const drop = await db
    .insertInto("Folder")
    .values({ ownerUserId: owner.id, name: "Drop", parentId: root.id })
    .returningAll()
    .executeTakeFirstOrThrow();
  await Promise.all(
    [1, 2, 3].map(() =>
      addLink({ owner, inbox: drop }, { addLink: false, access: "view" }),
    ),
  );
  expect(
    await countRows(db.selectFrom("ShareLink").where("folderId", "=", drop.id)),
  ).toBe(1);
});

it("never opens an address that became upload only during another change", async () => {
  const base = await setup({});
  const added = await addLink(base, { access: "view" });
  const change = (
    service: typeof sharingService,
    access: "upload" | "view_upload",
  ) =>
    service.updateShare({
      actorUserId: base.owner.id,
      shareId: added.share.id,
      expiresAt: added.share.expiresAt,
      downloadDisabled: false,
      access,
    });
  // The link turns upload only after this change has read it.
  const late = createSharingService({
    repo: {
      ...sharingRepository,
      findShareById: async (id) => {
        const share = await sharingRepository.findShareById(id);
        await change(sharingService, "upload");
        return share;
      },
    },
  });
  await expect(change(late, "view_upload")).rejects.toMatchObject({
    code: "SHARE_CHANGED",
  });
  const page = await app.request(`/s/${added.token}/view`);
  expect(await page.json()).toMatchObject({ resolution: { kind: "upload" } });
});

it("replaces only the owner's own link, whatever else a request names", async () => {
  const mine = await setup({});
  const other = await setup({});
  const replaced = await addLink(mine, {
    addLink: false,
    fileId: other.shareId,
  });
  expect(replaced.share).toMatchObject({ id: mine.shareId, fileId: null });
  // A link an older version saved with someone else's folder next to its own.
  const file = await db
    .insertInto("File")
    .values({
      ownerUserId: other.owner.id,
      folderId: other.root.id,
      originalName: "Own.txt",
      storageKey: `files/${other.owner.storageId}/Own.txt`,
      mimeType: "text/plain",
      sizeBytes: 1,
    })
    .returningAll()
    .executeTakeFirstOrThrow();
  await db
    .insertInto("ShareLink")
    .values({
      createdByUserId: other.owner.id,
      targetType: "file",
      fileId: file.id,
      folderId: mine.inbox.id,
      tokenLookupKey: randomUUID(),
      tokenHash: randomUUID(),
      expiresAt: replaced.share.expiresAt,
    })
    .execute();
  const again = await addLink(mine, { addLink: false });
  expect(again.share.id).toBe(mine.shareId);
});

it("refuses uploads through a view link", async () => {
  const { owner, inbox } = await setup({});
  const { token } = await sharingService.createOrReissueShare({
    actorUserId: owner.id,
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
    db
      .updateTable("Folder")
      .set({ parentId: root.id })
      .where("id", "=", folderId)
      .returningAll()
      .executeTakeFirstOrThrow(),
  );

  expect(done.status).toBe(403);
  expect(await filesIn(folderId)).toEqual([]);
});
