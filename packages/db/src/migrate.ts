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

const withLock = async <T>(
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
    // Columns without a zone store UTC, whatever zone the server is in. A time
    // limit set for this user must not stop a large drive's update halfway.
    await client.query(
      "SET TimeZone TO 'UTC'; SET statement_timeout TO 0; SET lock_timeout TO 0; SET transaction_timeout TO 0",
    );
    const { rows } = await client.query<{ locked: boolean }>(
      "SELECT pg_try_advisory_lock($1) AS locked",
      [LOCK_ID],
    );
    if (!rows[0]!.locked) {
      console.info("[startup] Waiting for another update of this database.");
      await client.query("SELECT pg_advisory_lock($1)", [LOCK_ID]);
    }
    return await work(client);
  } finally {
    // Closing the connection also frees the lock.
    await client.end().catch(() => {});
  }
};

// Some older files open and close a transaction of their own. Inside this one
// that COMMIT would save the file without its history row.
const withoutOwnTransaction = (sql: string) =>
  /^\s*BEGIN;/.test(sql)
    ? sql.replace(/^\s*BEGIN;/, "").replace(/COMMIT;\s*$/, "")
    : sql;

const assertUsable = async (client: Client) => {
  const { rows } = await client.query<{ history: boolean; used: boolean }>(
    `SELECT to_regclass('"_prisma_migrations"') IS NOT NULL AS history,
            EXISTS (SELECT 1 FROM pg_tables WHERE schemaname = current_schema()) AS used`,
  );
  if (!rows[0]!.history && rows[0]!.used)
    throw new MigrationError(
      "This database already has tables that Staaash did not make. Give Staaash an empty database of its own.",
    );
};

const assertNoneFailed = async (client: Client) => {
  const { rows } = await client.query<{ name: string; logs: string | null }>(
    `SELECT migration_name AS name, logs FROM "_prisma_migrations"
      WHERE finished_at IS NULL AND rolled_back_at IS NULL
      ORDER BY started_at`,
  );
  const [failed] = rows;
  if (!failed) return;
  throw new MigrationError(
    `An earlier version stopped in the middle of the database update ${failed.name}, so Staaash cannot tell if it was saved.${
      failed.logs ? `\n${failed.logs.trim()}\n` : " "
    }Restore the backup from before that update. If you know that nothing of it was saved, run "node dist/server/prepare-database.mjs --rolled-back ${failed.name}" in the web container and start again.`,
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
  withLock(databaseUrl, async (client) => {
    await assertUsable(client);
    await client.query(CREATE_HISTORY);
    await assertNoneFailed(client);
    const { rows } = await client.query<{ name: string }>(
      `SELECT migration_name AS name FROM "_prisma_migrations"
        WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL`,
    );
    const applied = new Set(rows.map(({ name }) => name));
    const waiting = migrations.filter(({ name }) => !applied.has(name));
    for (const [index, migration] of waiting.entries()) {
      console.info(
        `[startup] Updating the database, ${index + 1} of ${waiting.length}: ${migration.name}`,
      );
      await apply(client, migration);
    }
    console.info("[startup] The database is up to date.");
    return waiting.map(({ name }) => name);
  });

/** Settles an update an older version left unfinished, on the owner's word. */
export const resolveFailedMigration = (
  databaseUrl: string,
  name: string,
  outcome: "applied" | "rolled-back",
) =>
  withLock(databaseUrl, async (client) => {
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
