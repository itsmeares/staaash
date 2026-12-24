import { mkdir, rm } from "node:fs/promises";
import path from "node:path";

import { Client } from "pg";
import { inject } from "vite-plus/test";

import {
  buildUrls,
  databaseIdentifier,
  workerDatabaseName,
} from "./vitest.postgres.global";

// Each file starts as a new install does, with its own copy of the migrated
// database and an empty storage folder. Files run side by side, one at a time
// per worker, so a worker's next file replaces what the last one left behind.
const worker = Number(process.env.VITEST_POOL_ID);
const template = inject("postgresDatabaseName");
const databaseName = workerDatabaseName(template, worker);
const { controlUrl, isolatedUrl } = buildUrls(
  inject("postgresControlUrl"),
  databaseName,
);
const storageRoot = path.join(inject("postgresStorageRoot"), String(worker));

const database = databaseIdentifier(databaseName);
const client = new Client({ connectionString: controlUrl });
await client.connect();
await client.query(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`);
await client.query(
  `CREATE DATABASE ${database} TEMPLATE ${databaseIdentifier(template)}`,
);
// No test cuts PostgreSQL's power, so none has to wait for its disk.
await client.query(`ALTER DATABASE ${database} SET synchronous_commit = off`);
await client.end();

await rm(storageRoot, { recursive: true, force: true });
await mkdir(storageRoot);

process.env.DATABASE_URL = isolatedUrl;
process.env.POSTGRES_TEST_DATABASE_URL = isolatedUrl;
process.env.POSTGRES_TEST_DATABASE_NAME = databaseName;
process.env.UPLOAD_LOCATION = storageRoot;
process.env.AUTH_SECRET ??= "postgres-test-placeholder-secret";
