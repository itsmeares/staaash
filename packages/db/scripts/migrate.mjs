// Brings the development database up to date. `--reset` empties it first.
import { existsSync } from "node:fs";

import { Client } from "pg";

import { fillDatabaseUrl } from "../dist/database-url.js";
import { runMigrations } from "../dist/migrate.js";

const envFile = new URL("../../../.env.local", import.meta.url);
if (existsSync(envFile)) process.loadEnvFile(envFile);
fillDatabaseUrl(process.env);
const connectionString = process.env.DATABASE_URL;
if (!connectionString) throw new Error("DATABASE_URL is required.");

if (process.argv.includes("--reset")) {
  const client = new Client({ connectionString });
  await client.connect();
  await client.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public");
  await client.end();
}
await runMigrations(connectionString);
