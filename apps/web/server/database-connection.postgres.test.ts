import {
  getDb,
  getStorageDb,
  getUploadPostgresPool,
  sql,
  toJson,
} from "@staaash/db/client";
import { afterAll, beforeAll, expect, it, vi } from "vite-plus/test";

import { createInstance, createOwner, row } from "./plain-sql.test-helper";

const db = getDb();

beforeAll(async () => {
  await createInstance();
  await sql`CREATE TABLE "Kept" (id text PRIMARY KEY)`.execute(db);
});
afterAll(async () => {
  await sql`DROP TABLE "Kept"`.execute(db);
});

const kept = async (id: string) =>
  (await sql`SELECT 1 FROM "Kept" WHERE id = ${id}`.execute(db)).rows.length;

it("reports the first error when the connection dies in a change", async () => {
  const change = db.transaction().execute(async (tx) => {
    await sql`INSERT INTO "Kept" VALUES ('cut')`.execute(tx);
    await sql`SELECT pg_terminate_backend(pg_backend_pid())`.execute(tx);
  });
  // 57P01 is what the server said. The failed ROLLBACK that follows says only
  // that the connection is gone.
  await expect(change).rejects.toMatchObject({ code: "57P01" });
  expect(await kept("cut")).toBe(0);
});

it("goes on after PostgreSQL ends a change that took too long", async () => {
  const change = db.transaction().execute(async (tx) => {
    await sql`SET LOCAL transaction_timeout = '100ms'`.execute(tx);
    await sql`INSERT INTO "Kept" VALUES ('slow')`.execute(tx);
    // The connection is closed while nothing waits for it.
    await new Promise((resolve) => setTimeout(resolve, 300));
    await sql`SELECT 1`.execute(tx);
  });
  await expect(change).rejects.toThrow();
  expect(await kept("slow")).toBe(0);
});

it("saves nothing when a failed query inside a change was caught", async () => {
  const change = db.transaction().execute(async (tx) => {
    await sql`INSERT INTO "Kept" VALUES ('caught')`.execute(tx);
    await sql`SELECT 1 / 0`.execute(tx).catch(() => {});
  });
  await expect(change).rejects.toThrow();
  expect(await kept("caught")).toBe(0);
});

it("gives up waiting when every storage connection is busy", async () => {
  const storage = getStorageDb();
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  const busy = Array.from({ length: 3 }, () =>
    storage.connection().execute(async (connection) => {
      await sql`SELECT 1`.execute(connection);
      await held;
    }),
  );
  try {
    await expect(sql`SELECT 1`.execute(storage)).rejects.toThrow("timeout");
  } finally {
    release();
    await Promise.all(busy);
  }
  await expect(sql`SELECT 1`.execute(storage)).resolves.toBeDefined();
}, 15_000);

it("lets an upload part wait while slow ones hold every connection", async () => {
  const pool = getUploadPostgresPool();
  const busy = await Promise.all([1, 2, 3].map(() => pool.connect()));
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const next = pool.connect();
  await vi.advanceTimersByTimeAsync(10 * 60_000);
  vi.useRealTimers();
  for (const client of busy) client.release();
  (await next).release();
});

it("adds up sizes past what a JavaScript number can hold", async () => {
  const { rows } = await sql<{
    total: bigint;
  }>`SELECT sum(n)::bigint AS total FROM (VALUES (9007199254740993::bigint), (1)) AS t(n)`.execute(
    db,
  );
  expect(rows[0]?.total).toBe(9007199254740994n);
});

it("takes empty and very long lists", async () => {
  const owner = await createOwner();
  const find = (ids: string[]) =>
    db.selectFrom("User").select("id").where("id", "in", ids).execute();
  expect(await find([])).toEqual([]);
  const many = Array.from({ length: 70_000 }, (_, index) => `none-${index}`);
  expect(await find([...many, owner.id])).toEqual([{ id: owner.id }]);
  const all = await db.selectFrom("User").select("id").execute();
  const others = db.selectFrom("User").select("id").where("id", "not in", []);
  expect(await others.execute()).toEqual(all);
});

it("saves JSON lists, text and null as JSON", async () => {
  for (const value of [["a", "b"], [], "text", null, { a: [1, null] }]) {
    await db
      .updateTable("Instance")
      .set({ updateReleases: toJson(value) })
      .execute();
    const saved = await db
      .selectFrom("Instance")
      .select([
        "updateReleases",
        sql<string>`"updateReleases"::text`.as("text"),
      ])
      .executeTakeFirstOrThrow();
    expect(saved.updateReleases).toEqual(value);
    expect(JSON.parse(saved.text)).toEqual(value);
  }
});

it("keeps the exact moment in any time zone", async () => {
  const moment = new Date("2026-03-29T01:30:00.123Z");
  const save = db
    .updateTable("Instance")
    .set({ lastUpdateCheckAt: moment })
    .returning("lastUpdateCheckAt");
  const saved = await db.connection().execute(async (connection) => {
    await sql`SET TimeZone = 'Asia/Tokyo'`.execute(connection);
    const result = await connection.executeQuery(save);
    await sql`SET TimeZone = 'UTC'`.execute(connection);
    return result.rows[0];
  });
  expect(saved?.lastUpdateCheckAt).toEqual(moment);
  expect(await row("Instance", "singleton")).toMatchObject({
    lastUpdateCheckAt: "2026-03-29T01:30:00.123+00:00",
  });
});
