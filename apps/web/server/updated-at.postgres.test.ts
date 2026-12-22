import { getDb, toJson } from "@staaash/db/client";
import { beforeAll, expect, it } from "vite-plus/test";

import {
  createInstance,
  createOwner,
  createStoredFile,
  insert,
  row,
  sql,
} from "./plain-sql.test-helper";

// The database fills in ids, "createdAt" and "updatedAt".

const OLD = new Date("2020-01-01T00:00:00.000Z");
let owner: Awaited<ReturnType<typeof createOwner>>;

beforeAll(async () => {
  await createInstance();
  owner = await createOwner();
});

const at = async (table: string, id: string) =>
  new Date((await row(table, id))!.updatedAt as string).getTime();

it("moves updatedAt in every table that has one, except a file's", async () => {
  const tables = await sql<{ name: string; moves: boolean }>(`
    SELECT c.relname AS name,
           EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = c.oid
                    AND tgfoid = 'staaash_set_updated_at'::regproc) AS moves
      FROM pg_class c JOIN pg_attribute a ON a.attrelid = c.oid
     WHERE c.relkind = 'r' AND c.relnamespace = 'public'::regnamespace
       AND a.attname = 'updatedAt' ORDER BY 1`);
  expect(tables).toHaveLength(16);
  // A file's updatedAt is the date of its content. Only new content moves it.
  expect(tables.filter(({ moves }) => !moves)).toEqual([
    { name: "File", moves: false },
  ]);
});

it("moves updatedAt on an update, but keeps a date the update sets", async () => {
  const job = await insert("BackgroundJob", {
    kind: "test",
    payloadJson: {},
    updatedAt: OLD,
  });
  expect(await at("BackgroundJob", job.id)).toBe(OLD.getTime());
  const before = Date.now() - 1_000;
  await getDb()
    .updateTable("BackgroundJob")
    .set({ priority: 5 })
    .where("id", "=", job.id)
    .returning("id")
    .executeTakeFirstOrThrow();
  expect(await at("BackgroundJob", job.id)).toBeGreaterThan(before);

  await getDb()
    .updateTable("BackgroundJob")
    .set({ priority: 6, updatedAt: OLD })
    .where("id", "=", job.id)
    .returning("id")
    .executeTakeFirstOrThrow();
  expect(await at("BackgroundJob", job.id)).toBe(OLD.getTime());
});

it("does not call a person changed because their files take more room", async () => {
  await sql(`UPDATE "User" SET "updatedAt" = $1`, [OLD]);
  await createStoredFile(owner, owner.rootId, "room.txt");
  const person = (await row("User", owner.id))!;
  expect(person.committedStorageBytes).toBeGreaterThan(0);
  expect(await at("User", owner.id)).toBe(OLD.getTime());
});

it("gives new rows ids that sort by time", async () => {
  const add = () =>
    getDb()
      .insertInto("BackgroundJob")
      .values({ kind: "t", payloadJson: toJson({}) })
      .returningAll()
      .executeTakeFirstOrThrow();
  const ids = [(await add()).id, (await add()).id, (await add()).id];
  expect(ids).toEqual([...ids].sort());
  for (const id of ids)
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-/);
});
