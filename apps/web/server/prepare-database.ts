import { setTimeout as delay } from "node:timers/promises";

import { Client } from "pg";

import { fillDatabaseUrl } from "@staaash/db/database-url";
import { resolveFailedMigration, runMigrations } from "@staaash/db/migrate";

// After a reboot Docker starts every container at once, so the database may
// still be starting when the server does. Waits until PostgreSQL itself
// answers. A real refusal, such as a wrong password, is left to the
// migrations that run next to report.
fillDatabaseUrl(process.env);
const connectionString = process.env.DATABASE_URL;
let reason: string | undefined;
while (connectionString) {
  const client = new Client({ connectionString });
  client.on("error", () => {});
  try {
    await client.connect();
    await client.end();
    break;
  } catch (error) {
    const answered =
      error instanceof Error &&
      "severity" in error &&
      (error as { code?: string }).code !== "57P03";
    if (answered) break;
    const message = error instanceof Error ? error.message : String(error);
    // Logged when the reason changes, not every second.
    if (message !== reason) {
      console.info("[startup] Waiting for the database.", { reason: message });
    }
    reason = message;
    await delay(1_000);
  }
}

const [flag, name = ""] = process.argv.slice(2);
try {
  if (!connectionString) throw new Error("DATABASE_URL is not configured.");
  if (!flag) await runMigrations(connectionString);
  else if (flag === "--rolled-back" || flag === "--applied")
    await resolveFailedMigration(
      connectionString,
      name,
      flag === "--applied" ? "applied" : "rolled-back",
    );
  else throw new Error(`Unknown option ${flag}.`);
} catch (error) {
  console.error("[startup] The database could not be prepared.", error);
  process.exitCode = 1;
}
