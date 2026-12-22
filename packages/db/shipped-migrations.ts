import { readdirSync, readFileSync } from "node:fs";

// Every migration this build ships, built into the code that runs them
// (migrate.ts) and the code the worker waits on (health.ts). All of them, not
// the newest: a migration merged late can sort before one already applied.
const root = new URL("prisma/migrations/", import.meta.url);
const migrations = readdirSync(root, { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .map((entry) => entry.name)
  .sort();
if (migrations.length === 0) {
  throw new Error("No migrations in prisma/migrations.");
}

export const shippedMigrationsDefine = {
  __STAAASH_MIGRATIONS__: JSON.stringify(migrations),
  __STAAASH_MIGRATION_FILES__: JSON.stringify(
    migrations.map((name) => ({
      name,
      sql: readFileSync(new URL(`${name}/migration.sql`, root), "utf8"),
    })),
  ),
};
