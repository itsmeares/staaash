import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
} from "kysely";
import { expect, it } from "vite-plus/test";

import type { DB } from "./generated/database";
import { safeFilters } from "./safe-filters";

const db = new Kysely<DB>({
  dialect: {
    createAdapter: () => new PostgresAdapter(),
    createDriver: () => new DummyDriver(),
    createIntrospector: (kysely) => new PostgresIntrospector(kysely),
    createQueryCompiler: () => new PostgresQueryCompiler(),
  },
  plugins: [safeFilters],
});
const files = () => db.selectFrom("File").select("id");

it.each([
  ["= null", files().where("folderId", "=", null), `"folderId" is null`],
  ["!= null", files().where("folderId", "!=", null), `"folderId" is not null`],
  ["in", files().where("id", "in", []), `"id" = any($1)`],
  ["not in", files().where("id", "not in", ["a"]), `"id" <> all($1)`],
])("writes %s so that it works", (_name, query, filter) => {
  expect(query.compile().sql).toBe(`select "id" from "File" where ${filter}`);
});

it("reaches filters inside other filters", () => {
  const inFolder = db
    .selectFrom("Folder")
    .select("id")
    .where("parentId", "=", null)
    .where("name", "in", ["a", "b"]);
  expect(files().where("folderId", "in", inFolder).compile()).toMatchObject({
    sql: `select "id" from "File" where "folderId" in (select "id" from "Folder" where "parentId" is null and "name" = any($1))`,
    parameters: [["a", "b"]],
  });
});

it("leaves a null that is saved, not compared", () => {
  const query = db.updateTable("File").set({ folderId: null });
  expect(query.where("id", "=", "a").compile()).toMatchObject({
    sql: `update "File" set "folderId" = $1 where "id" = $2`,
    parameters: [null, "a"],
  });
});
