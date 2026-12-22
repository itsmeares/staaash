import { Client } from "pg";
import { inject } from "vite-plus/test";

process.env.DATABASE_URL = inject("postgresDatabaseUrl");
process.env.POSTGRES_TEST_DATABASE_URL = inject("postgresDatabaseUrl");
process.env.POSTGRES_TEST_DATABASE_NAME = inject("postgresDatabaseName");
process.env.UPLOAD_LOCATION = inject("postgresStorageRoot");
process.env.AUTH_SECRET ??= "postgres-test-placeholder-secret";

// The files share one database. Each starts with empty tables, as a new install
// does, so rows an earlier file left behind cannot change a result.
const client = new Client({
  connectionString: inject("postgresDatabaseUrl"),
});
await client.connect();
await client.query(`DO $$ BEGIN EXECUTE (
  SELECT 'TRUNCATE ' || string_agg(oid::regclass::text, ', ') || ' RESTART IDENTITY'
    FROM pg_class
   WHERE relkind = 'r' AND relnamespace = 'public'::regnamespace
     AND relname <> '_prisma_migrations'); END $$`);
await client.end();
