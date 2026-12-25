import { randomUUID } from "node:crypto";
import { getDb, sql } from "@staaash/db/client";
import { readArchiveSelection } from "@staaash/db/archive-selection";
import { findOrCreateZipArchive } from "@staaash/db/zip-archives";
import { beforeAll, describe, expect, it } from "vite-plus/test";
import { assertIsolatedPostgresTestTarget } from "../vitest.postgres.global";
import { countRows } from "./count-rows.test-helper";

const db = getDb();
beforeAll(() =>
  assertIsolatedPostgresTestTarget({
    databaseUrl: process.env.DATABASE_URL!,
    databaseName: process.env.POSTGRES_TEST_DATABASE_NAME!,
  }),
);
const fixture = async () => {
  const id = randomUUID();
  await db
    .insertInto("User")
    .values({
      id,
      email: `${id}@archive.test`,
      storageId: id,
      passwordHash: "fake",
    })
    .execute();
  const folder = await db
    .insertInto("Folder")
    .values({ ownerUserId: id, name: "Documents" })
    .returningAll()
    .executeTakeFirstOrThrow();
  const request = async (retentionDays = 1) => {
    const selection = await readArchiveSelection(id, [], [folder.id]);
    return findOrCreateZipArchive({
      userId: id,
      contentKey: selection.contentKey,
      idsJson: { fileIds: [], folderIds: [folder.id] },
      retentionDays,
      sourceSizeBytes: 0n,
    });
  };
  return { id, folder, request };
};

describe("archive cache with PostgreSQL", () => {
  it("reuses unchanged folders and rebuilds after nested uploads and edits", async () => {
    const { id, folder, request } = await fixture();
    const first = await request();
    await db
      .updateTable("ZipArchive")
      .set({ status: "ready" })
      .where("id", "=", first.archive.id)
      .returning("id")
      .executeTakeFirstOrThrow();
    expect((await request()).archive.id).toBe(first.archive.id);
    const child = await db
      .insertInto("Folder")
      .values({ ownerUserId: id, parentId: folder.id, name: "Nested" })
      .returningAll()
      .executeTakeFirstOrThrow();
    const withEmpty = await request();
    expect(withEmpty.archive.id).not.toBe(first.archive.id);
    const file = await db
      .insertInto("File")
      .values({
        ownerUserId: id,
        folderId: child.id,
        originalName: "hello.txt",
        storageKey: `files/${id}/hello.txt`,
        mimeType: "text/plain",
        sizeBytes: 4n,
        contentChecksum: "aaaa",
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    const uploaded = await request();
    expect(uploaded.archive.id).not.toBe(withEmpty.archive.id);
    expect((await request()).archive.id).toBe(uploaded.archive.id);
    await db
      .updateTable("Folder")
      .set({ color: "blue" })
      .where("id", "=", child.id)
      .returning("id")
      .executeTakeFirstOrThrow();
    expect((await request()).archive.id).toBe(uploaded.archive.id);
    for (const data of [
      { contentChecksum: "bbbb" },
      { originalName: "renamed.txt" },
      { folderId: folder.id },
      { deletedAt: new Date() },
      { deletedAt: null },
    ]) {
      const before = await request();
      await db
        .updateTable("File")
        .set(data)
        .where("id", "=", file.id)
        .returning("id")
        .executeTakeFirstOrThrow();
      expect((await request()).archive.id).not.toBe(before.archive.id);
    }
    await db
      .updateTable("File")
      .set({ storageStatus: "missing" })
      .where("id", "=", file.id)
      .returning("id")
      .executeTakeFirstOrThrow();
    await expect(request()).rejects.toThrow("is missing from storage");
  });
  it("reuses a finished zip for good when zips are kept forever", async () => {
    const { request } = await fixture();
    const first = await request(0);
    await db
      .updateTable("ZipArchive")
      .set({ status: "ready" })
      .where("id", "=", first.archive.id)
      .execute();
    expect((await request(0)).archive.id).toBe(first.archive.id);
    expect((await request(1)).archive.id).not.toBe(first.archive.id);
  });
  it("zips a picked file only while its Locked side still matches", async () => {
    const { id, folder } = await fixture();
    const lockedRoot = await db
      .insertInto("Folder")
      .values({
        ownerUserId: id,
        parentId: folder.id,
        name: ".staaash-locked",
        isLockedRoot: true,
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    const file = await db
      .insertInto("File")
      .values({
        ownerUserId: id,
        folderId: folder.id,
        originalName: "note.txt",
        storageKey: `files/${id}/note.txt`,
        mimeType: "text/plain",
        sizeBytes: 1,
        contentChecksum: "aaaa",
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    const outside = await readArchiveSelection(id, [file.id], []);
    await expect(
      readArchiveSelection(id, [file.id], [], true),
    ).rejects.toMatchObject({ code: "FILE_NOT_FOUND" });

    await db
      .updateTable("File")
      .set({ folderId: lockedRoot.id })
      .where("id", "=", file.id)
      .returning("id")
      .executeTakeFirstOrThrow();
    await expect(readArchiveSelection(id, [file.id], [])).rejects.toMatchObject(
      { code: "FILE_NOT_FOUND" },
    );
    const inside = await readArchiveSelection(id, [file.id], [], true);
    expect(inside.contentKey).not.toBe(outside.contentKey);

    await db
      .updateTable("File")
      .set({ folderId: null })
      .where("id", "=", file.id)
      .returning("id")
      .executeTakeFirstOrThrow();
    await expect(
      readArchiveSelection(id, [file.id], []),
    ).resolves.toHaveProperty("contentKey");
  });

  it("creates one archive and one job for concurrent requests", async () => {
    const { request } = await fixture();
    const results = await Promise.all(
      Array.from({ length: 8 }, () => request()),
    );
    const ids = new Set(results.map((result) => result.archive.id));
    expect(ids.size).toBe(1);
    expect(
      await countRows(
        db
          .selectFrom("BackgroundJob")
          .where(
            "dedupeKey",
            "=",
            `zip.archive.generate:${results[0]!.archive.id}`,
          ),
      ),
    ).toBe(1);
  });
  it("keeps expired records and bytes attached to their old ID", async () => {
    const { request } = await fixture();
    const old = await request();
    await db
      .updateTable("ZipArchive")
      .set({
        status: "ready",
        expiresAt: new Date(0),
        storageKey: `archives/${old.archive.id}.zip`,
      })
      .where("id", "=", old.archive.id)
      .returning("id")
      .executeTakeFirstOrThrow();
    const fresh = await request();
    expect(fresh.archive.id).not.toBe(old.archive.id);
    expect(
      await db
        .selectFrom("ZipArchive")
        .selectAll()
        .where("id", "=", old.archive.id)
        .executeTakeFirstOrThrow(),
    ).toMatchObject({
      status: "ready",
      storageKey: `archives/${old.archive.id}.zip`,
    });
    expect((await request()).archive.id).toBe(fresh.archive.id);
  });
  it("repairs a queued archive whose request stopped before scheduling", async () => {
    const { request } = await fixture();
    const first = await request();
    await db
      .deleteFrom("BackgroundJob")
      .where("dedupeKey", "=", `zip.archive.generate:${first.archive.id}`)
      .execute();
    expect((await request()).archive.id).toBe(first.archive.id);
    expect(
      await countRows(
        db
          .selectFrom("BackgroundJob")
          .where("dedupeKey", "=", `zip.archive.generate:${first.archive.id}`),
      ),
    ).toBe(1);
  });
  it("rolls back the archive when job creation fails", async () => {
    const { id, request } = await fixture();
    await sql
      .raw(
        `CREATE FUNCTION reject_archive_test_job() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'archive queue test failure'; END $$`,
      )
      .execute(db);
    await sql
      .raw(
        `CREATE TRIGGER reject_archive_test_job BEFORE INSERT ON "BackgroundJob" FOR EACH ROW EXECUTE FUNCTION reject_archive_test_job()`,
      )
      .execute(db);
    try {
      await expect(request()).rejects.toThrow("archive queue test failure");
      expect(
        await countRows(db.selectFrom("ZipArchive").where("userId", "=", id)),
      ).toBe(0);
    } finally {
      await sql
        .raw(`DROP TRIGGER reject_archive_test_job ON "BackgroundJob"`)
        .execute(db);
      await sql.raw(`DROP FUNCTION reject_archive_test_job()`).execute(db);
    }
    expect((await request()).created).toBe(true);
  });
});
