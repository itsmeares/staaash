import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Client } from "pg";
import { expect, inject, it } from "vite-plus/test";
import { getDb, sql } from "@staaash/db/client";
import { getSearchPage } from "@/server/retrieval/search-page";
import {
  getSearchMatchKind,
  normalizeSearchText,
  prepareSearchCandidate,
} from "@/server/search";
import { createFilesRepository } from "./repository";

it("keeps indexed candidates complete for literal normalized name matching across writes", async () => {
  const db = getDb();
  const owner = await db
    .insertInto("User")
    .values({
      email: `${randomUUID()}@search.test`,
      storageId: randomUUID(),
      passwordHash: "test-only",
    })
    .returningAll()
    .executeTakeFirstOrThrow();
  const other = await db
    .insertInto("User")
    .values({
      email: `${randomUUID()}@search.test`,
      storageId: randomUUID(),
      passwordHash: "test-only",
    })
    .returningAll()
    .executeTakeFirstOrThrow();
  const root = await db
    .insertInto("Folder")
    .values({ ownerUserId: owner.id, name: "Files", isFilesRoot: true })
    .returningAll()
    .executeTakeFirstOrThrow();
  const folder = await db
    .insertInto("Folder")
    .values({ ownerUserId: owner.id, name: "Finance", parentId: root.id })
    .returningAll()
    .executeTakeFirstOrThrow();
  for (const [index, name] of [
    "Résumé.TXT",
    "resume-notes.txt",
    "budget.xlsx",
    "100%_done.txt",
    "a\\b.txt",
    "İstanbul.txt",
    "Łódź.txt",
    "ﬁle.txt",
    "ＡＢＣ.txt",
    "e\u0301cho.txt",
  ].entries()) {
    await db
      .insertInto("File")
      .values({
        ownerUserId: owner.id,
        folderId: index % 2 ? folder.id : null,
        originalName: name,
        storageKey: randomUUID(),
        mimeType: "text/plain",
        sizeBytes: 1,
      })
      .execute();
  }
  for (const overrides of [
    { ownerUserId: other.id },
    { deletedAt: new Date() },
    { storageStatus: "missing" as const },
  ]) {
    await db
      .insertInto("File")
      .values({
        ownerUserId: owner.id,
        originalName: "Résumé.TXT",
        storageKey: randomUUID(),
        mimeType: "text/plain",
        sizeBytes: 1,
        ...overrides,
      })
      .execute();
  }
  const repository = createFilesRepository();
  const search = async (query: string) =>
    (await getSearchPage(owner.id, query)).items.filter(
      (item) => item.kind === "file",
    );
  for (const query of [
    "resume",
    "RÉSUMÉ",
    "e",
    "re",
    "xlsx",
    "none",
    "%",
    "_",
    "100%_",
    "a\\b",
    "istanbul",
    "Ł",
    "ﬁ",
    "ＡＢＣ",
    "e\u0301",
  ]) {
    const candidates = (
      await sql<{ id: string; originalName: string; folderId: string | null }>`
      SELECT id, "originalName", "folderId" FROM "File" WHERE "ownerUserId" = ${owner.id}
      AND "deletedAt" IS NULL AND "storageStatus" = 'available'
      AND (strpos(unaccent(lower("originalName")), unaccent(lower(${query}))) > 0
        OR ("folderId" = ${folder.id} AND position(staaash_list_search_text(${query}) in staaash_list_search_text(${folder.name})) > 0))`.execute(
        db,
      )
    ).rows;
    const expected = candidates.filter((file) =>
      getSearchMatchKind(
        normalizeSearchText(query),
        prepareSearchCandidate(
          file.originalName,
          `Files / ${file.folderId === folder.id ? "Finance / " : ""}${file.originalName}`,
        ),
      ),
    );
    expect((await search(query)).map((file) => file.id).sort(), query).toEqual(
      expected.map((file) => file.id).sort(),
    );
  }
  const renamed = await db
    .selectFrom("File")
    .selectAll()
    .where("ownerUserId", "=", owner.id)
    .where("originalName", "=", "Résumé.TXT")
    .where("deletedAt", "is", null)
    .where("storageStatus", "=", "available")
    .executeTakeFirstOrThrow();
  await db
    .updateTable("File")
    .set({ originalName: "Café.txt", searchName: "forged" })
    .where("id", "=", renamed.id)
    .returning("id")
    .executeTakeFirstOrThrow();
  expect((await search("cafe")).map((file) => file.id)).toEqual([renamed.id]);
  expect(await search("forged")).toEqual([]);
  await db
    .updateTable("File")
    .set({ deletedAt: new Date() })
    .where("id", "=", renamed.id)
    .returning("id")
    .executeTakeFirstOrThrow();
  expect(await search("cafe")).toEqual([]);
  await db
    .updateTable("File")
    .set({ deletedAt: null, storageStatus: "missing" })
    .where("id", "=", renamed.id)
    .returning("id")
    .executeTakeFirstOrThrow();
  expect(await search("cafe")).toEqual([]);
  await db
    .updateTable("File")
    .set({ storageStatus: "available", folderId: folder.id })
    .where("id", "=", renamed.id)
    .returning("id")
    .executeTakeFirstOrThrow();
  expect((await search("cafe")).map((file) => file.id)).toEqual([renamed.id]);
  expect(
    await repository.listFilesByIds(other.id, [renamed.id], {
      includeDeleted: true,
      includeMissing: true,
    }),
  ).toEqual([]);
  expect(await repository.listFilesByIds(owner.id, [])).toEqual([]);
});

it("backfills legacy names without changing revisions, and rolls back renames atomically", async () => {
  const client = new Client({
    connectionString: inject("postgresDatabaseUrl"),
  });
  const schema = `search_migration_${randomUUID().replaceAll("-", "")}`;
  await client.connect();
  try {
    await client.query(`CREATE SCHEMA "${schema}"`);
    await client.query(`SET search_path TO "${schema}", public`);
    await client.query(
      `CREATE TABLE "File" (id TEXT PRIMARY KEY, "originalName" TEXT NOT NULL, "deletedAt" TIMESTAMP, "storageStatus" public."FileStorageStatus" DEFAULT 'available', "updatedAt" TIMESTAMP DEFAULT '2026-01-01', "storageRevision" INT DEFAULT 7)`,
    );
    await client.query(
      `INSERT INTO "File"(id,"originalName") VALUES ('legacy','Résumé.TXT')`,
    );
    const migration = await readFile(
      new URL(
        "../../../../packages/db/prisma/migrations/20261017000000_file_search_name/migration.sql",
        import.meta.url,
      ),
      "utf8",
    );
    await client.query(migration);
    expect(
      (
        await client.query(
          `SELECT "searchName", "storageRevision", "updatedAt"::text AS "updatedAt" FROM "File"`,
        )
      ).rows,
    ).toEqual([
      {
        searchName: "resume.txt",
        storageRevision: 7,
        updatedAt: "2026-01-01 00:00:00",
      },
    ]);
    await client.query(
      `INSERT INTO "File"(id,"originalName","searchName") VALUES ('inserted','Café.txt','forged')`,
    );
    expect(
      (
        await client.query(
          `SELECT "searchName" FROM "File" WHERE id='inserted'`,
        )
      ).rows,
    ).toEqual([{ searchName: "cafe.txt" }]);
    await client.query("BEGIN");
    await client.query(
      `UPDATE "File" SET "originalName"='new.txt' WHERE id='legacy'`,
    );
    expect(
      (await client.query(`SELECT "searchName" FROM "File" WHERE id='legacy'`))
        .rows,
    ).toEqual([{ searchName: "new.txt" }]);
    await client.query("ROLLBACK");
    expect(
      (
        await client.query(
          `SELECT "originalName", "searchName" FROM "File" WHERE id='legacy'`,
        )
      ).rows,
    ).toEqual([{ originalName: "Résumé.TXT", searchName: "resume.txt" }]);
    const index = await client.query(
      `SELECT indexdef FROM pg_indexes WHERE schemaname=$1 AND indexname='File_searchName_trgm_idx'`,
      [schema],
    );
    expect(index.rows[0].indexdef).toContain("gin_trgm_ops");
  } finally {
    await client.query("ROLLBACK");
    await client.query("SET search_path TO public");
    await client.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await client.end();
  }
});
