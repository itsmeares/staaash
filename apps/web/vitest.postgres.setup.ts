import { readdir, rm } from "node:fs/promises";
import path from "node:path";

import { Client } from "pg";
import { inject } from "vite-plus/test";

process.env.DATABASE_URL = inject("postgresDatabaseUrl");
process.env.POSTGRES_TEST_DATABASE_URL = inject("postgresDatabaseUrl");
process.env.POSTGRES_TEST_DATABASE_NAME = inject("postgresDatabaseName");
process.env.UPLOAD_LOCATION = inject("postgresStorageRoot");
process.env.AUTH_SECRET ??= "postgres-test-placeholder-secret";

// The files share one database and one storage folder. Each starts with both
// empty, as a new install does, so nothing an earlier file left behind can
// change a result.
const storageRoot = inject("postgresStorageRoot");
for (const name of await readdir(storageRoot))
  await rm(path.join(storageRoot, name), { recursive: true });
const client = new Client({
  connectionString: inject("postgresDatabaseUrl"),
});
await client.connect();
await client.query(`DO $$ BEGIN EXECUTE (
  SELECT 'TRUNCATE ' || string_agg(oid::regclass::text, ', ') || ' RESTART IDENTITY'
    FROM pg_class
   WHERE relkind = 'r' AND relnamespace = 'public'::regnamespace
     AND relname <> '_prisma_migrations'); END $$`);
// TRUNCATE also drops what PostgreSQL knows about the tables, which the last
// migration measures on a new install. Deletes take five times as long without.
await client.query("ANALYZE");
await client.end();
