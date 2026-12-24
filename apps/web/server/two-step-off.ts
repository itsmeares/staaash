import { fillDatabaseUrl } from "@staaash/db/database-url";
import { getDb } from "@staaash/db/client";

import { turnOffTwoStep } from "@/server/auth/two-step";

// The way back in for an owner who lost the phone and the recovery codes. Only
// someone who can run commands on the server gets to it:
// node dist/server/two-step-off.mjs you@example.com
fillDatabaseUrl(process.env);
const email = process.argv[2]?.trim().toLowerCase();
const db = getDb();
try {
  const user = email
    ? await db
        .selectFrom("User")
        .select("id")
        .where("email", "=", email)
        .executeTakeFirst()
    : null;
  if (!email) {
    console.error("Add the email to turn two-step sign-in off for.");
    process.exitCode = 1;
  } else if (user) {
    await turnOffTwoStep(user.id);
    console.info(`Two-step sign-in is off for ${email}.`);
  } else {
    console.error(`Nobody here has the email ${email}.`);
    process.exitCode = 1;
  }
} finally {
  await db.destroy();
}
