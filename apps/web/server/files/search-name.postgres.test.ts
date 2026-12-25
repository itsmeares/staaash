import { randomUUID } from "node:crypto";
import { expect, it } from "vite-plus/test";
import { getDb } from "@staaash/db/client";
import { getSearchPage } from "@/server/retrieval/search-page";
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
  // Every second file is in "Finance", whose name counts for its files.
  const inFinance = [
    "resume-notes.txt",
    "100%_done.txt",
    "İstanbul.txt",
    "ﬁle.txt",
    "e\u0301cho.txt",
  ];
  for (const [query, names] of [
    ["resume", ["Résumé.TXT", "resume-notes.txt"]],
    ["RÉSUMÉ", ["Résumé.TXT", "resume-notes.txt"]],
    ["re", ["Résumé.TXT", "resume-notes.txt"]],
    ["e", ["Résumé.TXT", "budget.xlsx", ...inFinance]],
    ["xlsx", ["budget.xlsx"]],
    ["none", []],
    ["%", ["100%_done.txt"]],
    ["_", ["100%_done.txt"]],
    ["100%_", ["100%_done.txt"]],
    ["a\\b", ["a\\b.txt"]],
    ["istanbul", ["İstanbul.txt"]],
    ["Ł", ["Łódź.txt"]],
    ["ﬁ", ["ﬁle.txt", ...inFinance.filter((name) => name !== "ﬁle.txt")]],
    ["ＡＢＣ", ["ＡＢＣ.txt"]],
    ["e\u0301", ["Résumé.TXT", "budget.xlsx", ...inFinance]],
  ] satisfies [string, string[]][]) {
    expect(
      (await search(query)).map((file) => file.name).sort(),
      query,
    ).toEqual(names.sort());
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
