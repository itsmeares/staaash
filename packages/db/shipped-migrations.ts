import { readdirSync } from "node:fs";

// Every migration this build ships, built into code that checks the database
// has them all (health.ts): the worker before it starts, the web server
// before it skips the migration tool. All of them, not the newest: a
// migration merged late can sort before one already applied.
const migrations = readdirSync(new URL("prisma/migrations", import.meta.url), {
  withFileTypes: true,
})
  .filter((entry) => entry.isDirectory())
  .map((entry) => entry.name);
if (migrations.length === 0) {
  throw new Error("No migrations in prisma/migrations.");
}

export const shippedMigrationsDefine = {
  __STAAASH_MIGRATIONS__: JSON.stringify(migrations),
};
