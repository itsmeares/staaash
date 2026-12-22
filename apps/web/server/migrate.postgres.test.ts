import { randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";

import { resolveFailedMigration, runMigrations } from "@staaash/db/migrate";
import { Client } from "pg";
import { afterEach, beforeEach, expect, inject, it } from "vite-plus/test";

// Each test updates a database of its own, the way a starting server does.

const controlUrl = new URL(inject("postgresDatabaseUrl"));
let databaseUrl: string;
let database: string;

const run = async <T extends object>(url: URL | string, text: string) => {
  const client = new Client({ connectionString: String(url) });
  await client.connect();
  try {
    return (await client.query<T>(text)).rows;
  } finally {
    await client.end();
  }
};
const query = <T extends object>(text: string) => run<T>(databaseUrl, text);

beforeEach(async () => {
  database = `staaash_test_${randomUUID().replaceAll("-", "")}`;
  await run(controlUrl, `CREATE DATABASE "${database}" TEMPLATE template0`);
  const url = new URL(controlUrl);
  url.pathname = `/${database}`;
  databaseUrl = url.toString();
});

afterEach(() => run(controlUrl, `DROP DATABASE "${database}" WITH (FORCE)`));

const history = async () =>
  (
    await query<{ row: string }>(
      `SELECT migration_name || ' ' || (finished_at IS NOT NULL) || ' ' || (rolled_back_at IS NOT NULL) AS row
         FROM "_prisma_migrations" ORDER BY started_at, migration_name`,
    )
  ).map(({ row }) => row);

const tables = async () =>
  (
    await query<{ name: string }>(
      `SELECT tablename AS name FROM pg_tables
        WHERE schemaname = 'public' AND tablename <> '_prisma_migrations' ORDER BY 1`,
    )
  ).map(({ name }) => name);

const one = { name: "1_one", sql: "CREATE TABLE one (id INT);" };
const two = { name: "2_two", sql: "CREATE TABLE two (id INT);" };
const broken = {
  name: "2_two",
  sql: "CREATE TABLE two (id INT); INSERT INTO two VALUES (1); SELECT 1 / 0;",
};

const migrationsRoot = new URL(
  "../../../packages/db/prisma/migrations/",
  import.meta.url,
);
const shipped = readdirSync(migrationsRoot)
  .filter((name) => /^\d/.test(name))
  .sort()
  .map((name) => ({
    name,
    sql: readFileSync(new URL(`${name}/migration.sql`, migrationsRoot), "utf8"),
  }));

const failedPrismaRow = (name: string) =>
  query(`INSERT INTO "_prisma_migrations" (id, checksum, migration_name)
         VALUES ('${randomUUID()}', 'x', '${name}')`);

it("makes a new database, and changes nothing on the next start", async () => {
  const applied = await runMigrations(databaseUrl);
  expect(applied.length).toBeGreaterThan(48);
  expect(applied).toEqual([...applied].sort());
  expect(await tables()).toContain("StorageMutation");
  const saved = await query(`SELECT * FROM "_prisma_migrations"`);
  expect(saved).toHaveLength(applied.length);
  expect(await runMigrations(databaseUrl)).toEqual([]);
  expect(await query(`SELECT * FROM "_prisma_migrations"`)).toEqual(saved);
});

it("runs each file once when servers start at the same moment", async () => {
  const slow = { ...one, sql: `${one.sql} SELECT pg_sleep(0.5);` };
  const results = await Promise.all(
    Array.from({ length: 5 }, () => runMigrations(databaseUrl, [slow, two])),
  );
  expect(results.flat().sort()).toEqual(["1_one", "2_two"]);
  expect(await history()).toEqual(["1_one true false", "2_two true false"]);
});

it("starts without waiting when nothing is left to do", async () => {
  await runMigrations(databaseUrl, [one]);
  const other = new Client({ connectionString: databaseUrl });
  await other.connect();
  try {
    await other.query("SELECT pg_advisory_lock(72707369)");
    expect(await runMigrations(databaseUrl, [one])).toEqual([]);
  } finally {
    await other.end();
  }
});

it("keeps to the public schema when the user has one of its own", async () => {
  await runMigrations(databaseUrl, [one]);
  await query(`CREATE SCHEMA AUTHORIZATION CURRENT_USER`);
  expect(await runMigrations(databaseUrl, [one, two])).toEqual(["2_two"]);
  expect(await tables()).toEqual(["one", "two"]);
});

it("saves nothing of a file that fails, and finishes once it is fixed", async () => {
  await expect(runMigrations(databaseUrl, [one, broken])).rejects.toMatchObject(
    {
      message: expect.stringContaining("2_two failed"),
      cause: { message: "division by zero" },
    },
  );
  expect(await tables()).toEqual(["one"]);
  expect(await history()).toEqual(["1_one true false"]);
  expect(await runMigrations(databaseUrl, [one, two])).toEqual(["2_two"]);
  expect(await tables()).toEqual(["one", "two"]);
});

it("saves nothing of a file whose connection is cut, and starts it again", async () => {
  const slow = { ...two, sql: `${two.sql} SELECT pg_sleep(30);` };
  const running = runMigrations(databaseUrl, [one, slow]);
  const outcome = expect(running).rejects.toThrow("2_two failed");
  for (;;) {
    const killed = await run(
      controlUrl,
      `SELECT pg_terminate_backend(pid) FROM pg_stat_activity
        WHERE datname = '${database}' AND query LIKE '%pg_sleep(30)%'`,
    );
    if (killed.length > 0) break;
    await delay(20);
  }
  await outcome;
  expect(await tables()).toEqual(["one"]);
  expect(await runMigrations(databaseUrl, [one, two])).toEqual(["2_two"]);
});

it("keeps a file that commits on its own inside its transaction", async () => {
  const own = {
    name: "1_own",
    sql: "BEGIN;\nCREATE TABLE one (id INT);\nSELECT 1 / 0;\nCOMMIT;\n",
  };
  await expect(runMigrations(databaseUrl, [own])).rejects.toThrow();
  expect(await tables()).toEqual([]);
  expect(
    await runMigrations(databaseUrl, [
      { ...own, sql: own.sql.replace("SELECT 1 / 0;\n", "") },
    ]),
  ).toEqual(["1_own"]);
  expect(await tables()).toEqual(["one"]);
});

it("ships no file that ends its transaction halfway", () => {
  const halfway = shipped.filter(({ sql }) => {
    const ends = sql.match(/^\s*(COMMIT|ROLLBACK|END TRANSACTION)\b.*$/gim);
    const wrapped = /^\s*BEGIN;[^]*COMMIT;\s*$/.test(sql);
    return (ends?.length ?? 0) !== (wrapped ? 1 : 0);
  });
  expect(halfway).toEqual([]);
});

it("stops at a file an older version left unfinished, until the owner decides", async () => {
  await runMigrations(databaseUrl, [one]);
  await failedPrismaRow("2_two");
  await expect(runMigrations(databaseUrl, [one, two])).rejects.toThrow(
    `\n"${process.execPath}"`,
  );
  const { platform } = process;
  Object.defineProperty(process, "platform", { value: "win32" });
  try {
    await expect(runMigrations(databaseUrl, [one, two])).rejects.toThrow(
      `PowerShell and start again:\n& "${process.execPath}"`,
    );
  } finally {
    Object.defineProperty(process, "platform", { value: platform });
  }
  expect(await tables()).toEqual(["one"]);

  await expect(
    resolveFailedMigration(databaseUrl, "9_other", "rolled-back"),
  ).rejects.toThrow("9_other");
  await resolveFailedMigration(databaseUrl, "2_two", "rolled-back");
  expect(await runMigrations(databaseUrl, [one, two])).toEqual(["2_two"]);
  expect(await history()).toEqual([
    "1_one true false",
    "2_two false true",
    "2_two true false",
  ]);
});

it("does not run a file again that the owner says was saved", async () => {
  await runMigrations(databaseUrl, [one]);
  await failedPrismaRow("2_two");
  await resolveFailedMigration(databaseUrl, "2_two", "applied");
  expect(await runMigrations(databaseUrl, [one, two])).toEqual([]);
  expect(await tables()).toEqual(["one"]);
});

it("runs a file that was added late, and leaves a newer version's rows alone", async () => {
  const three = { name: "3_three", sql: "CREATE TABLE three (id INT);" };
  await runMigrations(databaseUrl, [one, three]);
  expect(await runMigrations(databaseUrl, [one, two])).toEqual(["2_two"]);
  expect(await tables()).toEqual(["one", "three", "two"]);
});

it("refuses a database that belongs to something else", async () => {
  await query("CREATE TABLE theirs (id INT)");
  await expect(runMigrations(databaseUrl, [one])).rejects.toThrow(
    "already has tables",
  );
  expect(await tables()).toEqual(["theirs"]);
});

it("keeps every stored moment when time columns get a zone", async () => {
  const last = shipped.findIndex(({ name }) =>
    name.endsWith("_real_times_and_ids"),
  );
  await runMigrations(databaseUrl, shipped.slice(0, last));
  // A PostgreSQL whose own zone is not UTC, as on Windows.
  await query(`ALTER DATABASE "${database}" SET TimeZone TO 'Asia/Tokyo'`);
  await query(`
    INSERT INTO "User" (id, email, "storageId", "passwordHash", "createdAt", "updatedAt", "disabledAt")
    VALUES ('u', 'u@times.test', 'u', 'x', '2026-03-29 01:30:00.123', '1969-12-31 23:59:59.999', NULL);
    INSERT INTO "File" (id, "ownerUserId", "originalName", "storageKey", "mimeType", "sizeBytes", "updatedAt", "clientModifiedAt")
    VALUES ('dated', 'u', 'a', 'files/u/a', 'text/plain', 1, '2026-01-02 03:04:05.006', '2020-10-25 02:30:00.7'),
           ('undated', 'u', 'b', 'files/u/b', 'text/plain', 1, '2026-01-02 03:04:05.006', NULL)`);
  await runMigrations(databaseUrl, shipped.slice(0, last + 1));

  expect(
    await query(`SELECT "createdAt", "updatedAt", "disabledAt" FROM "User"`),
  ).toEqual([
    {
      createdAt: new Date("2026-03-29T01:30:00.123Z"),
      updatedAt: new Date("1969-12-31T23:59:59.999Z"),
      disabledAt: null,
    },
  ]);
  expect(
    await query(`SELECT id, "modifiedAt" FROM "File" ORDER BY id`),
  ).toEqual([
    { id: "dated", modifiedAt: new Date("2020-10-25T02:30:00.700Z") },
    { id: "undated", modifiedAt: new Date("2026-01-02T03:04:05.006Z") },
  ]);
  expect(
    await query(`SELECT table_name, column_name FROM information_schema.columns
      WHERE table_schema = 'public' AND data_type = 'timestamp without time zone'`),
  ).toEqual([]);
});
