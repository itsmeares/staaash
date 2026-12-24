import { createHash, randomUUID } from "node:crypto";

import { Client } from "pg";

type Migration = { name: string; sql: string };

// Every file in prisma/migrations, built in (shipped-migrations.ts).
declare const __STAAASH_MIGRATION_FILES__: Migration[];

// The lock Prisma's tool took before v2.3, so an older Staaash that updates
// the same database and this one never run at the same time.
const LOCK_ID = 72_707_369;

// Prisma's own table, kept as it is: an existing drive's history stays valid.
const CREATE_HISTORY = `
  CREATE TABLE IF NOT EXISTS "_prisma_migrations" (
    id VARCHAR(36) PRIMARY KEY NOT NULL,
    checksum VARCHAR(64) NOT NULL,
    finished_at TIMESTAMPTZ,
    migration_name VARCHAR(255) NOT NULL,
    logs TEXT,
    rolled_back_at TIMESTAMPTZ,
    started_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    applied_steps_count INTEGER NOT NULL DEFAULT 0
  )`;

export class MigrationError extends Error {}

const withConnection = async <T>(
  databaseUrl: string,
  work: (client: Client) => Promise<T>,
) => {
  const client = new Client({
    connectionString: databaseUrl,
    keepAlive: true,
  });
  // A lost connection also rejects the running query. Unheard, the event
  // alone would end the process without a message.
  client.on("error", () => {});
  await client.connect();
  try {
    // Columns without a zone store UTC, whatever zone the server is in. The
    // tables are in "public", even when this user has a schema of its own. A
    // time limit set for the user must not stop a large drive's update halfway.
    await client.query(
      "SET TimeZone TO 'UTC'; SET search_path TO public; SET statement_timeout TO 0; SET lock_timeout TO 0; SET transaction_timeout TO 0",
    );
    return await work(client);
  } finally {
    // Closing the connection also frees the lock.
    await client.end().catch(() => {});
  }
};

const takeLock = async (client: Client) => {
  const { rows } = await client.query<{ locked: boolean }>(
    "SELECT pg_try_advisory_lock($1) AS locked",
    [LOCK_ID],
  );
  if (rows[0]!.locked) return;
  console.info("[startup] Waiting for another update of this database.");
  await client.query("SELECT pg_advisory_lock($1)", [LOCK_ID]);
};

// Some older files open and close a transaction of their own. Inside this one
// that COMMIT would save the file without its history row.
const withoutOwnTransaction = (sql: string) =>
  /^\s*BEGIN;/.test(sql)
    ? sql.replace(/^\s*BEGIN;/, "").replace(/COMMIT;\s*$/, "")
    : sql;

const createHistory = async (client: Client) => {
  const { rows } = await client.query<{ used: boolean }>(
    `SELECT EXISTS (SELECT 1 FROM pg_tables WHERE schemaname = 'public') AS used`,
  );
  if (rows[0]!.used)
    throw new MigrationError(
      "This database already has tables that Staaash did not make. Give Staaash an empty database of its own.",
    );
  await client.query(CREATE_HISTORY);
};

type Applied = { name: string; finished: boolean; logs: string | null };

/** Null when Staaash never used this database. */
const readHistory = async (client: Client) => {
  const { rows } = await client.query<{ exists: boolean }>(
    `SELECT to_regclass('"_prisma_migrations"') IS NOT NULL AS exists`,
  );
  if (!rows[0]!.exists) return null;
  const history = await client.query<Applied>(
    `SELECT migration_name AS name, finished_at IS NOT NULL AS finished, logs
       FROM "_prisma_migrations" WHERE rolled_back_at IS NULL
      ORDER BY started_at`,
  );
  return history.rows;
};

// The same Node and settings that are running now, in the container or on
// Windows. PowerShell runs a quoted path only after an &.
const howToSettle = (name: string) => {
  const command = [process.execPath, ...process.execArgv, process.argv[1]]
    .map((part) => `"${part}"`)
    .join(" ");
  return process.platform === "win32"
    ? `in an administrator PowerShell and start again:\n& ${command} --rolled-back ${name}`
    : `where the web server runs and start again:\n${command} --rolled-back ${name}`;
};

const assertNoneFailed = (history: Applied[]) => {
  const failed = history.find((row) => !row.finished);
  if (!failed) return;
  throw new MigrationError(
    `An earlier version stopped in the middle of the database update ${failed.name}, so Staaash cannot tell if it was saved.${
      failed.logs ? `\n${failed.logs.trim()}\n` : " "
    }Restore the backup from before that update. If you know that nothing of it was saved, run this ${howToSettle(failed.name)}`,
  );
};

const apply = async (client: Client, { name, sql }: Migration) => {
  const checksum = createHash("sha256").update(sql).digest("hex");
  await client.query("BEGIN");
  try {
    await client.query(withoutOwnTransaction(sql));
    // In the same transaction, so a crash saves both or neither.
    await client.query(
      `INSERT INTO "_prisma_migrations"
         (id, checksum, migration_name, finished_at, applied_steps_count)
       VALUES ($1, $2, $3, clock_timestamp(), 1)`,
      [randomUUID(), checksum, name],
    );
    await client.query("COMMIT");
  } catch (cause) {
    // Keep the first error when the connection is gone too.
    await client.query("ROLLBACK").catch(() => {});
    throw new MigrationError(
      `The database update ${name} failed. Nothing of it was saved.`,
      { cause },
    );
  }
};

/** Runs every migration this build ships that the database does not have yet. */
export const runMigrations = (
  databaseUrl: string,
  migrations = __STAAASH_MIGRATION_FILES__,
) =>
  withConnection(databaseUrl, async (client) => {
    const notIn = (history: Applied[]) => {
      const applied = new Set(history.map(({ name }) => name));
      return migrations.filter(({ name }) => !applied.has(name));
    };
    // A start with nothing to do needs no lock, so it never waits for one.
    let history = await readHistory(client);
    const isDone = history?.every((row) => row.finished);
    if (!history || !isDone || notIn(history).length) {
      await takeLock(client);
      history = await readHistory(client);
      if (!history) await createHistory(client);
    }
    assertNoneFailed(history ?? []);
    const waiting = notIn(history ?? []);
    for (const [index, migration] of waiting.entries()) {
      console.info(
        `[startup] Updating the database, ${index + 1} of ${waiting.length}: ${migration.name}`,
      );
      await apply(client, migration);
    }
    console.info("[startup] The database is up to date.");
    return waiting.map(({ name }) => name);
  });

/**
 * Empties the tables of a Staaash nobody uses yet and lets `fill` put a backup
 * in their place. A web server that starts meanwhile waits for the lock before
 * it touches the database. `fill` saves everything or nothing, so when it is
 * stopped this can run again. Asked again under the lock whether it is in use,
 * because what this drops cannot come back.
 */
export const refillDatabase = (
  databaseUrl: string,
  isInUse: () => Promise<boolean>,
  fill: () => Promise<void>,
) =>
  withConnection(databaseUrl, async (client) => {
    await takeLock(client);
    if (await isInUse()) return;
    await client.query("DROP SCHEMA IF EXISTS public CASCADE");
    await client.query("CREATE SCHEMA public");
    await fill();
  });

/** Settles an update an older version left unfinished, on the owner's word. */
export const resolveFailedMigration = (
  databaseUrl: string,
  name: string,
  outcome: "applied" | "rolled-back",
) =>
  withConnection(databaseUrl, async (client) => {
    await takeLock(client);
    const { rowCount } = await client.query(
      `UPDATE "_prisma_migrations" SET
         finished_at = CASE WHEN $2 THEN now() END,
         rolled_back_at = CASE WHEN $2 THEN NULL ELSE now() END
        WHERE migration_name = $1 AND finished_at IS NULL AND rolled_back_at IS NULL`,
      [name, outcome === "applied"],
    );
    if (!rowCount)
      throw new MigrationError(
        `No unfinished database update is called ${name}.`,
      );
  });
