import { randomUUID } from "node:crypto";

import { getDb, sql } from "@staaash/db/client";

/** Makes PostgreSQL refuse the changes that match `when` until `run` ends. */
export const whileRefusing = async <T>(
  change: {
    event: "INSERT" | "UPDATE" | "DELETE";
    table: string;
    when: string;
  },
  run: () => Promise<T>,
) => {
  const db = getDb();
  const name = `refuse_${randomUUID().replaceAll("-", "")}`;
  await sql
    .raw(
      `CREATE FUNCTION ${name}() RETURNS trigger AS $$
       BEGIN RAISE EXCEPTION 'refused by the test'; END $$ LANGUAGE plpgsql`,
    )
    .execute(db);
  await sql
    .raw(
      `CREATE TRIGGER ${name} BEFORE ${change.event} ON "${change.table}"
       FOR EACH ROW WHEN (${change.when}) EXECUTE FUNCTION ${name}()`,
    )
    .execute(db);
  try {
    return await run();
  } finally {
    await sql.raw(`DROP TRIGGER ${name} ON "${change.table}"`).execute(db);
    await sql.raw(`DROP FUNCTION ${name}`).execute(db);
  }
};
