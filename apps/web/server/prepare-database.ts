import { spawnSync } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";

import { Client } from "pg";

import { fillDatabaseUrl } from "@staaash/db/database-url";
import { areMigrationsApplied } from "@staaash/db/health";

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

// The Prisma CLI takes about 2 s to start even with nothing to apply. Skip it
// when the database already has this build's migrations, by the same check
// the worker waits on. Anything else, including an error, runs it.
if (!(await areMigrationsApplied().catch(() => false))) {
  const { status } = spawnSync("prisma", ["migrate", "deploy"], {
    stdio: "inherit",
  });
  process.exitCode = status ?? 1;
}
