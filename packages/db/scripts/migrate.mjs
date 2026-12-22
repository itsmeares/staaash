// Brings the development database up to date. `--reset` empties it first.
import { existsSync } from "node:fs";

import { Client } from "pg";

import { fillDatabaseUrl } from "../dist/database-url.js";
import { resolveFailedMigration, runMigrations } from "../dist/migrate.js";

const envFile = new URL("../../../.env.local", import.meta.url);
if (existsSync(envFile)) process.loadEnvFile(envFile);
fillDatabaseUrl(process.env);
const connectionString = process.env.DATABASE_URL;
if (!connectionString) throw new Error("DATABASE_URL is required.");

const [flag, name] = process.argv.slice(2);
if (flag && !["--reset", "--rolled-back"].includes(flag))
  throw new Error(`Unknown option: ${flag}`);
if (flag === "--reset") {
  const client = new Client({ connectionString });
  await client.connect();
  await client.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public");
  await client.end();
}
// runMigrations prints this option when an update was cut off.
if (flag === "--rolled-back")
  await resolveFailedMigration(connectionString, name, "rolled-back");
else await runMigrations(connectionString);
