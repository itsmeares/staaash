import { randomUUID } from "node:crypto";
import { expect, it } from "vite-plus/test";
import { getDb, sql, toJson } from "@staaash/db/client";
import { getListWindow } from "./list-window";
import { getHomeRecents, getRetrievalPage } from "./retrieval/page";
import { getSearchPage } from "./retrieval/search-page";
import {
  getActivityPage,
  resolveActivitySelection,
} from "./retrieval/activity-page";
import { createFilesService } from "./files/service";
import { getViewerWindow } from "./files/viewer-window";
import {
  compareSearchResults,
  getSearchMatchKind,
  normalizeSearchText,
  prepareSearchCandidate,
} from "./search";

const db = getDb();
async function fixture() {
  const user = await db
    .insertInto("User")
    .values({
      email: `${randomUUID()}@list.test`,
      storageId: randomUUID(),
      passwordHash: "test-only",
    })
    .returningAll()
    .executeTakeFirstOrThrow();
  const root = await db
    .insertInto("Folder")
    .values({ ownerUserId: user.id, name: "Files", isFilesRoot: true })
    .returningAll()
    .executeTakeFirstOrThrow();
  const folder = await db
    .insertInto("Folder")
    .values({ ownerUserId: user.id, name: "Café photos", parentId: root.id })
    .returningAll()
    .executeTakeFirstOrThrow();
  const names = [
    "File 10.txt",
    "File 2.txt",
    "File 1.txt",
    "Résumé.pdf",
    "Cafe.txt",
    "İstanbul.txt",
    "Łódź.txt",
    "Ｆｕｌｌ.txt",
    "ΟΣ.txt",
    "padded.txt \t",
  ];
  await db
    .insertInto("File")
    .values(
      Array.from({ length: 233 }, (_, n) => ({
        id: `${user.id}-${n}`,
        ownerUserId: user.id,
        folderId: folder.id,
        originalName: names[n] ?? `File ${n}.txt`,
        storageKey: randomUUID(),
        sizeBytes: BigInt(n),
        mimeType: n === 3 ? "application/pdf" : "text/plain",
        createdAt: new Date(2026, 0, 1, 0, n),
        updatedAt: new Date(2026, 0, 1, 0, n),
      })),
    )
    .execute();
  return {
    user,
    root,
    folder,
    files: await db
      .selectFrom("File")
      .selectAll()
      .where("ownerUserId", "=", user.id)
      .execute(),
  };
}

it("pages the complete natural order, applies filters before the limit, and keeps private rows out", async () => {
  const { user, folder, files } = await fixture();
  const other = await fixture();
  const options = {
    userId: user.id,
    scope: "folder" as const,
    folderId: folder.id,
  };
  const pages = await Promise.all(
    [0, 100, 200].map((offset) =>
      getListWindow({
        ...options,
        query: { offset, sort: "name", direction: "asc" },
      }),
    ),
  );
  const expected = [...files]
    .sort(
      (a, b) =>
        a.originalName.localeCompare(b.originalName, "en", {
          numeric: true,
          sensitivity: "base",
        }) || a.id.localeCompare(b.id, "en"),
    )
    .map((file) => file.id);
  expect(pages.map((page) => page.items.length)).toEqual([100, 100, 33]);
  expect(pages.flatMap((page) => page.items.map((item) => item.id))).toEqual(
    expected,
  );
  expect(pages.map((page) => page.total)).toEqual([233, 233, 233]);
  expect(
    (await getListWindow({ ...options, query: { filter: "pdf" } })).items.map(
      (item) => item.id,
    ),
  ).toEqual([files.find((file) => file.mimeType.includes("pdf"))!.id]);
  expect(
    (await getListWindow({ ...options, query: { find: "File 232" } })).total,
  ).toBe(1);
  expect(
    (await getListWindow({ ...options, userId: other.user.id })).total,
  ).toBe(0);
  expect(await getListWindow({ ...options, query: { offset: 10000 } })).toEqual(
    { items: [], total: 233 },
  );
});

it("hydrates only the requested favorite and activity window, including trash in activity", async () => {
  const { user, files } = await fixture();
  await db
    .insertInto("FavoriteFile")
    .values(files.map((file) => ({ userId: user.id, fileId: file.id })))
    .execute();
  await db
    .insertInto("RecentFile")
    .values(
      files.map((file) => ({
        userId: user.id,
        fileId: file.id,
        lastInteractedAt: file.createdAt,
        lastAction: "uploaded",
      })),
    )
    .execute();
  const newest = [...files].sort(
    (a, b) => b.createdAt.getTime() - a.createdAt.getTime(),
  )[0]!;
  await db
    .updateTable("File")
    .set({ deletedAt: new Date() })
    .where("id", "=", newest.id)
    .returning("id")
    .executeTakeFirstOrThrow();
  const recent = await getRetrievalPage(user.id, "recent", { limit: 8 });
  expect(recent.items).toHaveLength(8);
  expect(recent.total).toBe(233);
  expect(recent.items[0]?.id).toBe(newest.id);
  expect(recent.items[0]?.deletedAt).not.toBeNull();
  const live = await getRetrievalPage(user.id, "recent", {
    limit: 8,
    liveOnly: true,
  });
  expect(live.total).toBe(232);
  expect(live.items.every((item) => !item.deletedAt)).toBe(true);
  const favorites = await getRetrievalPage(user.id, "favorites");
  expect(favorites.items).toHaveLength(100);
  expect(favorites.total).toBe(232);
  expect(favorites.items.every((item) => item.isFavorite)).toBe(true);

  // A file with no viewer links to the real download route.
  await db
    .updateTable("File")
    .set({
      originalName: "setup.exe",
      mimeType: "application/octet-stream",
      deletedAt: null,
    })
    .where("id", "=", newest.id)
    .returning("id")
    .executeTakeFirstOrThrow();
  const [opaque] = (await getRetrievalPage(user.id, "recent", { limit: 1 }))
    .items;
  expect(opaque).toMatchObject({
    id: newest.id,
    href: `/api/files/files/${newest.id}/download`,
  });
});

it("fills Home's file list even when newer folders fill the mixed list", async () => {
  const { user, root, files } = await fixture();
  const at = (minute: number) => new Date(2026, 5, 1, 0, minute);
  const locked = await db
    .insertInto("Folder")
    .values({
      ownerUserId: user.id,
      name: "Locked",
      parentId: root.id,
      isLockedRoot: true,
    })
    .returningAll()
    .executeTakeFirstOrThrow();
  const [secret, trashed, ...live] = files;
  await db
    .updateTable("File")
    .set({ folderId: locked.id })
    .where("id", "=", secret!.id)
    .execute();
  await db
    .updateTable("File")
    .set({ deletedAt: new Date() })
    .where("id", "=", trashed!.id)
    .execute();
  const visitFiles = (rows: typeof files, date: Date) =>
    db
      .insertInto("RecentFile")
      .values(
        rows.map((file) => ({
          userId: user.id,
          fileId: file.id,
          lastInteractedAt: date,
          lastAction: "opened" as const,
        })),
      )
      .onConflict((conflict) =>
        conflict
          .columns(["userId", "fileId"])
          .doUpdateSet({ lastInteractedAt: date }),
      )
      .execute();
  const expectSameLists = async () => {
    const [home, recent, onlyFiles] = await Promise.all([
      getHomeRecents(user.id),
      getRetrievalPage(user.id, "recent", { limit: 8, liveOnly: true }),
      getRetrievalPage(user.id, "recent", {
        limit: 6,
        liveOnly: true,
        filesOnly: true,
      }),
    ]);
    expect(home).toEqual({ recent: recent.items, files: onlyFiles.items });
    return home;
  };

  expect(await expectSameLists()).toEqual({ recent: [], files: [] });

  // One shared date, so only the name order decides which files make the list.
  await visitFiles([secret!, trashed!], at(60));
  await visitFiles(live.slice(0, 2), at(1));
  expect((await expectSameLists()).files).toHaveLength(2);
  await visitFiles(live, at(1));
  expect((await expectSameLists()).recent).toHaveLength(8);

  const folders = await db
    .insertInto("Folder")
    .values(
      Array.from({ length: 10 }, (_, n) => ({
        ownerUserId: user.id,
        name: `Folder ${10 - n}`,
        parentId: root.id,
      })),
    )
    .returningAll()
    .execute();
  await db
    .insertInto("RecentFolder")
    .values(
      folders.map((folder, n) => ({
        userId: user.id,
        folderId: folder.id,
        lastInteractedAt: at(n < 3 ? 30 : 20),
        lastAction: "opened" as const,
      })),
    )
    .execute();
  const home = await expectSameLists();
  expect(home.recent.map((item) => item.kind)).toEqual(
    Array.from({ length: 8 }, () => "folder"),
  );
  expect(home.files).toHaveLength(6);

  // A file between the folders belongs to both lists.
  await visitFiles(live.slice(100, 101), at(25));
  const mixed = await expectSameLists();
  expect(mixed.recent[3]?.id).toBe(live[100]!.id);
  expect(mixed.files[0]?.id).toBe(live[100]!.id);
});

it("leads to the folder of a file whose content is missing", async () => {
  const { user, folder, files } = await fixture();
  const { id } = files[0]!;
  await db
    .updateTable("File")
    .set({ storageStatus: "missing" })
    .where("id", "=", id)
    .execute();
  await db
    .insertInto("FavoriteFile")
    .values({ userId: user.id, fileId: id })
    .execute();

  expect((await getRetrievalPage(user.id, "favorites")).items).toMatchObject([
    {
      id,
      contentMissing: true,
      href: `/files/f/${folder.id}?show=${id}`,
    },
  ]);
});

it("keeps search matching and rank order across page boundaries", async () => {
  const { user, folder, files } = await fixture();
  const candidates = [
    {
      id: folder.id,
      kind: "folder",
      name: folder.name,
      pathLabel: `Files / ${folder.name}`,
      modifiedAt: folder.modifiedAt,
    },
    ...files.map((file) => ({
      id: file.id,
      kind: "file",
      name: file.originalName,
      pathLabel: `Files / ${folder.name} / ${file.originalName}`,
      modifiedAt: file.modifiedAt,
    })),
  ];
  for (const query of [
    "txt",
    "cafe",
    "file",
    "232",
    "resume",
    "istanbul",
    "łodz",
    "full",
    "photos",
    "ος",
    "οσ",
    "padded.txt",
  ]) {
    const nameCandidates = (
      await sql<{
        id: string;
      }>`SELECT id FROM "File" WHERE "ownerUserId"=${user.id} AND "searchName" LIKE ('%' || unaccent(lower(${query})) || '%')`.execute(
        db,
      )
    ).rows;
    const ids = new Set(nameCandidates.map((row) => row.id));
    const expected = candidates
      .filter(
        (item) =>
          item.kind === "folder" ||
          ids.has(item.id) ||
          normalizeSearchText(folder.name).includes(normalizeSearchText(query)),
      )
      .flatMap((item) => {
        const candidate = prepareSearchCandidate(item.name, item.pathLabel);
        const matchKind = getSearchMatchKind(
          normalizeSearchText(query),
          candidate,
        );
        return matchKind ? [{ ...item, ...candidate, matchKind }] : [];
      })
      .sort(compareSearchResults);
    const first = await getSearchPage(user.id, query);
    const second = await getSearchPage(user.id, query, { offset: 50 });
    expect(first.total, query).toBe(expected.length);
    expect(
      [...first.items, ...second.items].map((item) => item.id),
      query,
    ).toEqual(expected.slice(0, 100).map((item) => item.id));
  }
});

it("matches words and separators along a folder path", async () => {
  const { user, folder } = await fixture();
  const addFolder = (name: string, parentId: string) =>
    db
      .insertInto("Folder")
      .values({ ownerUserId: user.id, name, parentId })
      .returningAll()
      .executeTakeFirstOrThrow();
  // A lone accent becomes a space, which only the ends of the whole path lose.
  const trip = await addFolder("Trip´", folder.id);
  const notes = await addFolder("´Ümit_Özet", trip.id);
  await db
    .insertInto("File")
    .values({
      ownerUserId: user.id,
      folderId: notes.id,
      originalName: "plan.txt",
      storageKey: randomUUID(),
      mimeType: "text/plain",
      sizeBytes: 1,
    })
    .execute();
  const search = async (query: string) =>
    Object.fromEntries(
      (await getSearchPage(user.id, query)).items.map((item) => [
        item.name,
        item.matchKind,
      ]),
    );
  const both = (kind: string) => ({ "plan.txt": kind, "´Ümit_Özet": kind });
  expect(await search("özet")).toEqual(both("exact"));
  expect(await search("ümi")).toEqual(both("prefix"));
  expect(await search("mit_o")).toEqual(both("substring"));
  expect(await search("´ümit_özet")).toEqual({
    "plan.txt": "substring",
    "´Ümit_Özet": "exact",
  });
  expect(await search("trip´ / ´ümit")).toEqual({ "´Ümit_Özet": "substring" });
  expect(await search("trip / ümit")).toEqual({});
});

it("counts a complete upload burst without sending every member, and resolves all its actions", async () => {
  const { user, files } = await fixture();
  await db
    .insertInto("RecentFile")
    .values(
      files.map((file) => ({
        userId: user.id,
        fileId: file.id,
        lastInteractedAt: file.createdAt,
        lastAction: "uploaded",
      })),
    )
    .execute();
  const page = await getActivityPage(user.id);
  expect(page.total).toBe(1);
  expect(page.items).toHaveLength(1);
  expect(page.items[0]?.batchSize).toBe(233);
  expect(page.items[0]?.batch).toHaveLength(5);
  const selected = await resolveActivitySelection(user.id, {}, [
    page.items[0]!.id,
  ]);
  expect(new Set(selected.map((item) => item.id))).toEqual(
    new Set(files.map((file) => file.id)),
  );
  const filtered = await getActivityPage(user.id, { filter: "pdf" });
  expect(filtered.total).toBe(1);
  expect(filtered.items[0]?.batch).toBeUndefined();
  const head = page.items[0]!.batchAnchor!;
  await db.deleteFrom("RecentFile").where("fileId", "=", head).execute();
  await expect(
    resolveActivitySelection(user.id, {}, [page.items[0]!.id]),
  ).rejects.toThrow("Activity changed");
});

it("keeps equal-date activity order and selection across load boundaries", async () => {
  const { user, files } = await fixture();
  await db
    .insertInto("RecentFile")
    .values(
      files.map((file) => ({
        userId: user.id,
        fileId: file.id,
        lastInteractedAt: new Date("2026-01-01T12:00:00Z"),
        lastAction: "uploaded",
      })),
    )
    .execute();
  const complete = await getListWindow({
    userId: user.id,
    scope: "recent",
    all: true,
  });
  const pages = await Promise.all(
    [0, 100, 200].map((offset) =>
      getListWindow({ userId: user.id, scope: "recent", query: { offset } }),
    ),
  );
  expect(pages.flatMap((page) => page.items)).toEqual(complete.items);
  const activity = await getActivityPage(user.id);
  expect(activity.total).toBe(1);
  expect(activity.items[0]?.batchSize).toBe(233);
  expect(activity.items[0]?.batch?.map((item) => item.id)).toEqual(
    complete.items.slice(0, 5).map((item) => item.id),
  );
});

it("keeps complete folder Details counts across batches and filters", async () => {
  const { user, folder, files } = await fixture();
  await db
    .insertInto("Folder")
    .values([
      { ownerUserId: user.id, name: "Child", parentId: folder.id },
      {
        ownerUserId: user.id,
        name: "Trashed",
        parentId: folder.id,
        deletedAt: new Date(),
      },
    ])
    .execute();
  await db
    .updateTable("File")
    .set({ storageStatus: "missing" })
    .where("id", "=", files[0]!.id)
    .returning("id")
    .executeTakeFirstOrThrow();
  await db
    .updateTable("File")
    .set({ deletedAt: new Date() })
    .where("id", "=", files[1]!.id)
    .returning("id")
    .executeTakeFirstOrThrow();
  const previousInstance = await db
    .selectFrom("Instance")
    .selectAll()
    .where("id", "=", "singleton")
    .executeTakeFirst();
  await db
    .insertInto("Instance")
    .values({
      id: "singleton",
      name: "List regression",
      storageProtocolVersion: 2,
    })
    .onConflict((conflict) =>
      conflict.column("id").doUpdateSet({ storageProtocolVersion: 2 }),
    )
    .execute();
  try {
    const service = createFilesService();
    for (const query of [
      {},
      { offset: 100 },
      { filter: "pdf" as const },
      { find: "nothing matches" },
    ]) {
      const listing = await service.getFilesListing({
        actorUserId: user.id,
        actorRole: "member",
        folderId: folder.id,
        query,
      });
      // One file is in the trash. The one that lost its content still counts.
      expect(listing.counts).toEqual({ folders: 1, files: 232 });
      expect(
        listing.childFolders.length + listing.files.length,
      ).toBeLessThanOrEqual(100);
    }
  } finally {
    if (previousInstance) {
      await db
        .updateTable("Instance")
        .set({
          storageProtocolVersion: previousInstance.storageProtocolVersion,
        })
        .where("id", "=", "singleton")
        .returning("id")
        .executeTakeFirstOrThrow();
    } else {
      await db
        .deleteFrom("Instance")
        .where("id", "=", "singleton")
        .returning("id")
        .executeTakeFirstOrThrow();
    }
  }
});

it("opens a bounded viewer window around a file beyond the first batch", async () => {
  const { user, folder, files } = await fixture();
  const target = files.find((file) => file.originalName === "File 180.txt")!;
  const page = await getViewerWindow(
    { actorUserId: user.id, lockedOpen: false },
    folder.id,
    {},
    target.id,
  );
  expect(page.files).toHaveLength(30);
  expect(page.files.findIndex((file) => file.id === target.id)).toBe(10);
  expect(page.start).toBeGreaterThan(100);
  expect(page.total).toBe(233);
  const next = await getViewerWindow(
    { actorUserId: user.id, lockedOpen: false },
    folder.id,
    {
      offset: page.start + 30,
    },
  );
  expect(next.start).toBe(page.start + 30);
  expect(
    page.files.some((file) => next.files.some((other) => other.id === file.id)),
  ).toBe(false);
});

it("keeps recovering files out of quick search and the viewer without hiding private list rows", async () => {
  const { user, folder, files } = await fixture();
  const other = await fixture();
  const file = files[0]!;
  const options = {
    userId: user.id,
    scope: "folder" as const,
    folderId: folder.id,
  };
  const mutation = await db
    .insertInto("StorageMutation")
    .values({
      ownerUserId: user.id,
      kind: "move_file",
      status: "running",
      intentJson: toJson({}),
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  await db
    .insertInto("StorageMutationEntity")
    .values({
      mutationId: mutation.id,
      entityType: "file",
      entityId: file.id,
      preRevision: 0,
      postRevision: 1,
    })
    .execute();
  expect((await getListWindow(options)).total).toBe(233);
  expect(
    (await getListWindow({ ...options, query: { usableOnly: true } })).total,
  ).toBe(232);
  const quick = await getSearchPage(user.id, file.originalName, {
    usableOnly: true,
  });
  expect(quick.items.some((item) => item.id === file.id)).toBe(false);
  await db
    .updateTable("StorageMutation")
    .set({ status: "succeeded" })
    .where("id", "=", mutation.id)
    .returning("id")
    .executeTakeFirstOrThrow();
  const recovery = await db
    .insertInto("StorageMutation")
    .values({
      ownerUserId: user.id,
      kind: "legacy_recovery",
      status: "recovery_required",
      intentJson: toJson({}),
    })
    .returningAll()
    .executeTakeFirstOrThrow();
  try {
    expect(
      (
        await getViewerWindow(
          { actorUserId: user.id, lockedOpen: false },
          folder.id,
        )
      ).total,
    ).toBe(0);
    expect(
      (await getSearchPage(user.id, "File", { usableOnly: true })).total,
    ).toBe(0);
    expect(
      (
        await getViewerWindow(
          { actorUserId: other.user.id, lockedOpen: false },
          other.folder.id,
        )
      ).total,
    ).toBe(233);
    await db
      .insertInto("StorageMutationResource")
      .values({
        mutationId: recovery.id,
        resourceKey: "storage:global-recovery",
        fenceToken: 1n,
      })
      .execute();
    expect(
      (
        await getViewerWindow(
          { actorUserId: other.user.id, lockedOpen: false },
          other.folder.id,
        )
      ).total,
    ).toBe(0);
    await db
      .updateTable("StorageMutationResource")
      .set({ releasedAt: new Date() })
      .where("mutationId", "=", recovery.id)
      .execute();
    expect(
      (
        await getViewerWindow(
          { actorUserId: other.user.id, lockedOpen: false },
          other.folder.id,
        )
      ).total,
    ).toBe(233);
  } finally {
    await db
      .updateTable("StorageMutationResource")
      .set({ releasedAt: new Date() })
      .where("mutationId", "=", recovery.id)
      .execute();
    await db
      .updateTable("StorageMutation")
      .set({ status: "succeeded" })
      .where("id", "=", recovery.id)
      .returning("id")
      .executeTakeFirstOrThrow();
  }
});
