import { setTimeout as delay } from "node:timers/promises";

import { type Db, getPostgresPool, sql as query } from "@staaash/db/client";
import { runStorageTransaction } from "@staaash/db/storage-transactions";
import { beforeAll, beforeEach, expect, it } from "vite-plus/test";

import { createInstance, insert, row, sql } from "./plain-sql.test-helper";

// Whatever ends a transaction, nothing of it stays, the caller gets the right
// answer, and the next one works. Vitest fails the run when a lost connection
// escapes as an uncaught error, which would stop the server.

const unavailable = { code: "STORAGE_TRANSACTION_UNAVAILABLE", status: 503 };
const busy = { code: "STORAGE_ADMISSION_BUSY", status: 503 };

const rename = (tx: Db) =>
  tx.updateTable("Instance").set({ name: "Changed" }).execute();

const name = async () => (await row("Instance", "singleton"))!.name;

beforeAll(() => createInstance());

beforeEach(async () => {
  await sql(`UPDATE "Instance" SET name = 'Test drive'`);
});

const expectWorking = async () => {
  expect(await name()).toBe("Test drive");
  // Every connection of the pool, so a broken one that went back shows up.
  await Promise.all(
    Array.from({ length: 3 }, () =>
      runStorageTransaction((tx) =>
        tx.selectFrom("Instance").select("id").execute(),
      ),
    ),
  );
  await runStorageTransaction(rename);
  expect(await name()).toBe("Changed");
};

it("stops work that takes too long between two queries", async () => {
  await expect(
    runStorageTransaction(async (tx) => {
      await rename(tx);
      await delay(5_500);
      await rename(tx);
    }),
  ).rejects.toMatchObject(unavailable);
  await expectWorking();
});

it("stops one query that takes too long", async () => {
  await expect(
    runStorageTransaction(async (tx) => {
      await rename(tx);
      await query`SELECT pg_sleep(20)`.execute(tx);
    }),
  ).rejects.toMatchObject(unavailable);
  await expectWorking();
});

it("survives PostgreSQL closing the connection in the middle", async () => {
  await expect(
    runStorageTransaction(async (tx) => {
      await rename(tx);
      const { rows } = await query<{
        pid: number;
      }>`SELECT pg_backend_pid() AS pid`.execute(tx);
      await sql("SELECT pg_terminate_backend($1)", [rows[0]!.pid]);
      await delay(100);
      await rename(tx);
    }),
  ).rejects.toThrow();
  await expectWorking();
});

it("says busy when another change holds the row", async () => {
  const other = await getPostgresPool().connect();
  try {
    await other.query("BEGIN");
    await other.query(`SELECT 1 FROM "Instance" FOR UPDATE`);
    await expect(runStorageTransaction(rename)).rejects.toMatchObject(busy);
  } finally {
    await other.query("ROLLBACK");
    other.release();
  }
  await expectWorking();
});

it("undoes everything and passes on the caller's own error", async () => {
  const error = new Error("changed my mind");
  await expect(
    runStorageTransaction(async (tx) => {
      await rename(tx);
      throw error;
    }),
  ).rejects.toBe(error);
  await expectWorking();
});

it("undoes everything when the database refuses a row", async () => {
  await insert("SystemSettings", { id: "singleton" });
  await expect(
    runStorageTransaction(async (tx) => {
      await rename(tx);
      await tx
        .insertInto("SystemSettings")
        .values({ id: "singleton" })
        .execute();
    }),
  ).rejects.toMatchObject({ code: "23505" });
  await expectWorking();
});

it("stops when the person cancelled", async () => {
  const stop = new AbortController();
  await expect(
    runStorageTransaction(
      async (tx) => {
        await rename(tx);
        stop.abort();
      },
      { signal: stop.signal },
    ),
  ).rejects.toMatchObject({ code: "UPLOAD_CANCELLED", status: 499 });
  await expectWorking();
});
