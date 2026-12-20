import { readdirSync } from "node:fs";

// The newest migration, built into code that checks the database has it
// (health.ts): the worker before it starts, the web server before it skips
// the migration tool.
const latestMigration = readdirSync(
  new URL("prisma/migrations", import.meta.url),
  { withFileTypes: true },
)
  .filter((entry) => entry.isDirectory())
  .map((entry) => entry.name)
  .sort()
  .at(-1);
if (!latestMigration) throw new Error("No migrations in prisma/migrations.");

export const latestMigrationDefine = {
  __STAAASH_LATEST_MIGRATION__: JSON.stringify(latestMigration),
};
