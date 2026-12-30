import { randomUUID } from "node:crypto";

import { beforeAll, expect, it } from "vite-plus/test";

import {
  createFolder,
  createInstance,
  createOwner,
  insert,
  sql,
} from "../plain-sql.test-helper";
import { getDuplicates, keepAllCopies } from "./clean-up";
import { createFilesService } from "./service";

const DAY_MS = 86_400_000;
const service = createFilesService();
beforeAll(() => createInstance());

const drive = async () => {
  const owner = await createOwner();
  let added = 0;
  return {
    ...owner,
    folder: async (name: string, parentId = owner.rootId) =>
      (await service.createFolder({ ...owner.actor, parentId, name })).folder
        .id,
    upload: async (
      name: string,
      content: string,
      folderId = owner.rootId,
      conflictStrategy: "fail" | "replace" = "fail",
    ) => {
      const { uploadedFiles } = await service.uploadFiles({
        ...owner.actor,
        folderId,
        items: [
          {
            clientKey: randomUUID(),
            originalName: name,
            conflictStrategy,
            file: new File([content], name),
          },
        ],
      });
      const { id } = uploadedFiles[0]!;
      // Uploads in one test can land in the same millisecond.
      await sql(`UPDATE "File" SET "createdAt" = $1 WHERE id = $2`, [
        new Date(Date.UTC(2026, 0, ++added)).toISOString(),
        id,
      ]);
      return id;
    },
  };
};

const link = (
  owner: { id: string },
  target: { fileId?: string; folderId?: string },
  values = {},
) =>
  insert("ShareLink", {
    createdByUserId: owner.id,
    targetType: target.fileId ? "file" : "folder",
    ...target,
    tokenLookupKey: randomUUID(),
    tokenHash: randomUUID(),
    expiresAt: new Date(Date.now() + DAY_MS),
    ...values,
  });

const namesOf = async (userId: string) =>
  (await getDuplicates(userId)).groups.map(({ items }) =>
    items.map((item) => item.name),
  );

it("finds the same content only, and never Locked, trash, lost, damaged or other people's files", async () => {
  const me = await drive();
  const other = await drive();
  const photos = await me.folder("Photos");
  await me.upload("holiday.mp4", "the same video");
  await me.upload("from phone.mp4", "the same video", photos);
  await me.upload("one letter off.mp4", "the same vide0");
  await me.upload("empty a.txt", "");
  await me.upload("empty b.txt", "");
  await other.upload("theirs.mp4", "the same video");
  const trashed = await me.upload("trashed.mp4", "the same video");
  await service.trashFile({ ...me.actor, fileId: trashed });
  const lost = await me.upload("lost.mp4", "the same video");
  await sql(`UPDATE "File" SET "storageStatus" = 'missing' WHERE id = $1`, [
    lost,
  ]);
  const damaged = await me.upload("damaged.mp4", "the same video");
  await sql(`UPDATE "File" SET "storageDamagedAt" = now() WHERE id = $1`, [
    damaged,
  ]);
  const locked = await insert("Folder", {
    ownerUserId: me.id,
    parentId: me.rootId,
    name: "Locked",
    isLockedRoot: true,
    locked: true,
  });
  const hidden = await me.upload("private.mp4", "the same video");
  await sql(`UPDATE "File" SET "folderId" = $1 WHERE id = $2`, [
    locked.id,
    hidden,
  ]);

  expect(await namesOf(me.id)).toEqual([["holiday.mp4", "from phone.mp4"]]);
  expect(await namesOf(other.id)).toEqual([]);
});

it("puts the copy in use first, then one not named a copy, then the oldest", async () => {
  const me = await drive();
  const album = await me.folder("Album");
  const trip = await me.folder("Trip", album);
  const inbox = await me.folder("Inbox");
  await me.upload("Oldest.jpg", "plain");
  await me.upload("Newer.jpg", "plain");
  await me.upload("Named (1).jpg", "named!");
  await me.upload("Named.jpg", "named!");
  await me.upload("Old.jpg", "shared by its folder");
  await me.upload("In album.jpg", "shared by its folder", trip);
  const notShown = await me.upload("First.jpg", "a link nobody can see it by");
  const off = await me.upload("Second.jpg", "a link nobody can see it by");
  await me.upload("Third.jpg", "a link nobody can see it by", inbox);
  await link(me, { folderId: album });
  await link(me, { folderId: inbox }, { access: "upload" });
  await link(me, { fileId: off }, { revokedAt: new Date() });
  await link(
    me,
    { fileId: notShown },
    { expiresAt: new Date(Date.now() - DAY_MS) },
  );
  const edited = await me.upload("Edited.txt", "first text");
  await me.upload("Clean.txt", "second text, much longer than the others");
  await me.upload(
    "Edited.txt",
    "second text, much longer than the others",
    me.rootId,
    "replace",
  );
  const favorite = await me.upload("Loved (2).txt", "favorite");
  await me.upload("Loved.txt", "favorite");
  await insert("FavoriteFile", {
    userId: me.id,
    fileId: favorite,
    quickAccessPinnedAt: new Date(),
  });

  const { groups, more } = await getDuplicates(me.id);
  expect(more).toBe(false);
  expect(
    groups.map(({ items }) =>
      items.map(({ name, shared, versions, isFavorite, isPinned }) =>
        [
          name,
          shared,
          versions && "versions",
          isFavorite && "favorite",
          isPinned && "pinned",
        ]
          .filter(Boolean)
          .join(" "),
      ),
    ),
  ).toEqual([
    // The one that frees the most comes first.
    ["First.jpg", "Second.jpg", "Third.jpg"],
    ["Edited.txt versions", "Clean.txt"],
    ["In album.jpg folder", "Old.jpg"],
    ["Loved (2).txt favorite pinned", "Loved.txt"],
    ["Named.jpg", "Named (1).jpg"],
    ["Oldest.jpg", "Newer.jpg"],
  ]);
  expect(groups[1]!.items[0]!.id).toBe(edited);
});

it("keeps all copies until one is new or changed, and only your own", async () => {
  const me = await drive();
  const other = await drive();
  const idsOf = async () =>
    (await getDuplicates(me.id)).groups.flatMap(({ kept, items }) =>
      items.map((item) => ({ id: item.id, kept })),
    );
  const ids = [
    await me.upload("a.txt", "same"),
    await me.upload("b.txt", "same"),
  ];
  const kept = (value: boolean) => ids.map((id) => ({ id, kept: value }));
  expect(await idsOf()).toEqual(kept(false));

  await keepAllCopies(other.id, ids, true);
  expect(await idsOf()).toEqual(kept(false));
  await keepAllCopies(me.id, ids, true);
  expect(await idsOf()).toEqual(kept(true));
  await keepAllCopies(me.id, ids, false);
  expect(await idsOf()).toEqual(kept(false));

  await keepAllCopies(me.id, ids, true);
  const added = await me.upload("c.txt", "same");
  expect(await idsOf()).toEqual([...kept(false), { id: added, kept: false }]);
  await service.trashFile({ ...me.actor, fileId: added });
  expect(await idsOf()).toEqual(kept(true));

  // Both get the same new content, so they are copies nobody has looked at.
  for (const name of ["a.txt", "b.txt"])
    await me.upload(name, "both changed", me.rootId, "replace");
  expect((await idsOf()).map((item) => item.kept)).toEqual([false, false]);
});

it("lists the files that take the most when there are too many copies", async () => {
  const me = await createOwner();
  const folder = await createFolder(me, me.rootId, "Backup");
  await sql(
    `INSERT INTO "File" ("ownerUserId", "folderId", "originalName", "storageKey", "mimeType", "sizeBytes", "contentChecksum")
     SELECT $1, $2, n || '.jpg', 'files/' || $1 || '/' || n, 'image/jpeg', n / 2 + 1, md5((n / 2)::text)
       FROM generate_series(0, 5999) n`,
    [me.id, folder.id],
  );
  // PostgreSQL does this by itself soon after a big change. Until then it plans
  // for an empty table, which can take longer than this test may.
  await sql(`ANALYZE`);
  const { groups, more } = await getDuplicates(me.id);
  expect(groups).toHaveLength(2500);
  expect(groups[0]!.sizeBytes).toBe(3000);
  expect(more).toBe(true);
});
