import { randomUUID } from "node:crypto";
import { expect, it } from "vite-plus/test";
import { getDb, sql } from "@staaash/db/client";
import { resolveViewerKind } from "@staaash/config/media-types";
import { fileMimeTypeSql } from "./file-types";
import { getListWindow } from "./list-window";
import { getActivityPage } from "./retrieval/activity-page";
import { getStorageBreakdown } from "./user-storage";
import { createResumableSession } from "./uploads/session-service";
import { stageUpload } from "./uploads";
import { getSystemSettings } from "./settings";

it("agrees on photos known by name across SQL, lists, activity, and storage", async () => {
  const db = getDb();
  const user = await db
    .insertInto("User")
    .values({
      email: `${randomUUID()}@types.test`,
      storageId: randomUUID(),
      passwordHash: "fake",
    })
    .returningAll()
    .executeTakeFirstOrThrow();
  const folder = await db
    .insertInto("Folder")
    .values({ ownerUserId: user.id, name: "Files", isFilesRoot: true })
    .returningAll()
    .executeTakeFirstOrThrow();
  const entries = [
    ["photo.HEIC", "application/octet-stream"],
    ["photo.HeIf", ""],
    ["photo.bin", " IMAGE/HEIC; charset=binary "],
    ["vendor.heic", "application/x-heic"],
    ["plain.jpg", "image/jpeg"],
    ["document.heic", "application/pdf"],
    ["notes.heic", "text/plain"],
    ["video.heic", "video/mp4"],
    ["notes.txt", "application/octet-stream"],
    ["heic", "application/octet-stream"],
    ["DSC_0001.NEF", "application/octet-stream"],
    ["IMG_0001.CR3", ""],
    ["DSC00001.ARW", "image/x-sony-arw"],
    ["notes.nef", "text/plain"],
    ["scan.TIFF", "application/octet-stream"],
    ["clip.mp4", "video/mp4"],
    ["clip.stl", "video/mp4"],
    ["song.final.mp3", "Audio/MPEG"],
    ["report.pdf", "application/pdf"],
    ["README", "application/octet-stream"],
    ["screenshot", "image/png"],
    ["holiday.2026.HEIC", "application/octet-stream"],
    ["holiday.heic.zip", "application/octet-stream"],
    ["holiday.heic.", "application/octet-stream"],
    [".heic", "application/octet-stream"],
    [".env", "application/octet-stream"],
  ] as const;
  const created = [];
  const totals = { photos: 0, videos: 0, audio: 0, documents: 0 };
  for (const [index, [name, mimeType]] of entries.entries()) {
    const { rows: result } = await sql<{ mime: string }>`
      SELECT ${fileMimeTypeSql(sql`${mimeType}`, sql`${name}`)} AS mime
    `.execute(getDb());
    const kind = resolveViewerKind(mimeType, name);
    expect(result[0]!.mime.startsWith("image/")).toBe(kind === "image");
    // Every file has its own bit, so a file in the wrong total always shows.
    const sizeBytes = 2 ** index;
    if (kind === "image") totals.photos += sizeBytes;
    else if (kind === "video") totals.videos += sizeBytes;
    else if (kind === "audio") totals.audio += sizeBytes;
    else totals.documents += sizeBytes;
    created.push(
      await db
        .insertInto("File")
        .values({
          ownerUserId: user.id,
          folderId: folder.id,
          originalName: name,
          mimeType,
          storageKey: `${user.storageId}/${name}`,
          sizeBytes: BigInt(sizeBytes),
        })
        .returningAll()
        .executeTakeFirstOrThrow(),
    );
  }
  const imageIds = created
    .filter(
      (file) => resolveViewerKind(file.mimeType, file.originalName) === "image",
    )
    .map((file) => file.id);
  const query = {
    userId: user.id,
    scope: "folder" as const,
    folderId: folder.id,
    query: { filter: "image" as const, limit: 2, sort: "name" as const },
  };
  const first = await getListWindow(query);
  const rest = await getListWindow({
    ...query,
    query: { ...query.query, offset: 2, limit: 100 },
  });
  expect(first.total).toBe(imageIds.length);
  expect(rest.total).toBe(imageIds.length);
  expect([...first.items, ...rest.items].map((file) => file.id).sort()).toEqual(
    imageIds.sort(),
  );
  await db
    .insertInto("RecentFile")
    .values(
      imageIds.map((fileId) => ({
        userId: user.id,
        fileId,
        lastAction: "uploaded",
        lastInteractedAt: new Date("2026-11-01T12:00:00Z"),
      })),
    )
    .execute();
  const activity = await getActivityPage(user.id);
  expect(activity.items).toHaveLength(1);
  expect(activity.items[0]!.batchNoun).toBe("photos");
  expect(activity.items[0]!.batchSize).toBe(imageIds.length);
  const storage = await getStorageBreakdown(user.id);
  expect(storage.byKind).toEqual({ ...totals, trash: 0, versions: 0 });
  expect(
    (
      await db
        .selectFrom("File")
        .selectAll()
        .where("id", "=", created[0]!.id)
        .executeTakeFirstOrThrow()
    ).mimeType,
  ).toBe("application/octet-stream");

  await getSystemSettings();
  for (const [name, expected] of [
    ["new.HEIC", "image/heic"],
    ["new.heif", "image/heif"],
  ] as const) {
    const session = await createResumableSession({
      ownerUserId: user.id,
      folderId: folder.id,
      originalName: name,
      mimeType: "application/octet-stream",
      totalSizeBytes: 4,
      expectedChecksum: null,
      conflictStrategy: "fail",
    });
    expect(session.mimeType).toBe(expected);
    const staged = await stageUpload({
      file: new File(["fake"], name, { type: "application/octet-stream" }),
      clientKey: randomUUID(),
      originalName: name,
      conflictStrategy: "fail",
    });
    expect(staged.mimeType).toBe(expected);
  }
});

it("finds 3D files and G-code by name for the type filter and the viewer", async () => {
  const db = getDb();
  const user = await db
    .insertInto("User")
    .values({
      email: `${randomUUID()}@types.test`,
      storageId: randomUUID(),
      passwordHash: "fake",
    })
    .returningAll()
    .executeTakeFirstOrThrow();
  const folder = await db
    .insertInto("Folder")
    .values({ ownerUserId: user.id, name: "Files", isFilesRoot: true })
    .returningAll()
    .executeTakeFirstOrThrow();
  const entries = [
    ["bracket.STL", "application/vnd.ms-pki.stl"],
    ["plate.3mf", "application/octet-stream"],
    ["lamp.glb", "model/gltf-binary"],
    ["scan.obj", ""],
    ["benchy.gcode", "application/octet-stream"],
    ["scene.gltf", "model/gltf+json"],
    ["notes.bin", "application/octet-stream"],
    // A declared 3D type without a 3D name never opens in the viewer.
    ["model.bin", "model/stl"],
  ] as const;
  const ids = new Map<string, string>();
  for (const [name, mimeType] of entries) {
    const file = await db
      .insertInto("File")
      .values({
        ownerUserId: user.id,
        folderId: folder.id,
        originalName: name,
        mimeType,
        storageKey: `${user.storageId}/${name}`,
        sizeBytes: 10n,
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    ids.set(name, file.id);
  }
  const list = async (query: object) =>
    (
      await getListWindow({
        userId: user.id,
        scope: "folder",
        folderId: folder.id,
        query: { sort: "name", limit: 100, ...query },
      })
    ).items
      .map((item) => entries.find(([name]) => ids.get(name) === item.id)![0])
      .sort();

  expect(await list({ filter: "model" })).toEqual(
    ["bracket.STL", "lamp.glb", "plate.3mf", "scan.obj"].sort(),
  );
  expect(await list({ filter: "text" })).toContain("benchy.gcode");
  // The viewer's arrows step through every file it can open, and only those.
  const viewable = entries
    .map(([name, mimeType]) => [name, resolveViewerKind(mimeType, name)])
    .filter(([, kind]) => kind)
    .map(([name]) => name!);
  expect(await list({ filesOnly: true, viewerOnly: true })).toEqual(
    viewable.sort(),
  );
});

it("opens office files by name in the viewer, whatever type they arrived with", async () => {
  const db = getDb();
  const user = await db
    .insertInto("User")
    .values({
      email: `${randomUUID()}@types.test`,
      storageId: randomUUID(),
      passwordHash: "fake",
    })
    .returningAll()
    .executeTakeFirstOrThrow();
  const folder = await db
    .insertInto("Folder")
    .values({ ownerUserId: user.id, name: "Files", isFilesRoot: true })
    .returningAll()
    .executeTakeFirstOrThrow();
  const entries = [
    ["Budget.XLSX", "application/octet-stream"],
    ["lease.doc", "application/msword"],
    [
      "plan.pptx",
      "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    ],
    ["letter.odt", "application/zip"],
    ["photo.docx", "image/jpeg"],
    ["notes.bin", "application/octet-stream"],
  ] as const;
  const ids = new Map<string, string>();
  for (const [name, mimeType] of entries) {
    const file = await db
      .insertInto("File")
      .values({
        ownerUserId: user.id,
        folderId: folder.id,
        originalName: name,
        mimeType,
        storageKey: `${user.storageId}/${name}`,
        sizeBytes: 10n,
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    ids.set(name, file.id);
  }
  const viewerList = (
    await getListWindow({
      userId: user.id,
      scope: "folder",
      folderId: folder.id,
      query: { sort: "name", limit: 100, filesOnly: true, viewerOnly: true },
    })
  ).items
    .map((item) => entries.find(([name]) => ids.get(name) === item.id)![0])
    .sort();
  const viewable = entries
    .filter(([name, mimeType]) => resolveViewerKind(mimeType, name))
    .map(([name]) => name);
  expect(viewerList).toEqual([...viewable].sort());
  expect(viewerList).not.toContain("notes.bin");
  // Docs lists every office file, the same as the icons say.
  const docs = (
    await getListWindow({
      userId: user.id,
      scope: "folder",
      folderId: folder.id,
      query: { sort: "name", limit: 100, filter: "text" },
    })
  ).items.map(
    (item) => entries.find(([name]) => ids.get(name) === item.id)![0],
  );
  expect(docs.sort()).toEqual(
    ["Budget.XLSX", "lease.doc", "letter.odt", "plan.pptx"].sort(),
  );
});

it("finds config and data files by name for the type filter and the viewer", async () => {
  const db = getDb();
  const user = await db
    .insertInto("User")
    .values({
      email: `${randomUUID()}@types.test`,
      storageId: randomUUID(),
      passwordHash: "fake",
    })
    .returningAll()
    .executeTakeFirstOrThrow();
  const folder = await db
    .insertInto("Folder")
    .values({ ownerUserId: user.id, name: "Files", isFilesRoot: true })
    .returningAll()
    .executeTakeFirstOrThrow();
  const entries = [
    ["app.cfg", "application/octet-stream"],
    ["data.json", "application/json"],
    ["feed.xml", "application/xml"],
    ["Settings.INI", ""],
    ["icon.xml", "image/svg+xml"],
    ["setup.exe", "application/octet-stream"],
  ] as const;
  const names = new Map<string, string>();
  for (const [name, mimeType] of entries) {
    const file = await db
      .insertInto("File")
      .values({
        ownerUserId: user.id,
        folderId: folder.id,
        originalName: name,
        mimeType,
        storageKey: `${user.storageId}/${name}`,
        sizeBytes: 10n,
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    names.set(file.id, name);
  }
  const list = async (query: object) =>
    (
      await getListWindow({
        userId: user.id,
        scope: "folder",
        folderId: folder.id,
        query: { sort: "name", limit: 100, ...query },
      })
    ).items
      .map((item) => names.get(item.id)!)
      .sort();
  const text = entries
    .filter(([name, mimeType]) => resolveViewerKind(mimeType, name) === "text")
    .map(([name]) => name);

  expect(text.sort()).toEqual(
    ["Settings.INI", "app.cfg", "data.json", "feed.xml"].sort(),
  );
  expect(await list({ filter: "text" })).toEqual(text);
  expect(await list({ filesOnly: true, viewerOnly: true })).toEqual(
    [...text, "icon.xml"].sort(),
  );
});
