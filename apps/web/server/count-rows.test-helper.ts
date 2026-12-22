import type { Database, SelectQueryBuilder } from "@staaash/db/client";

/** How many rows a query without a `select` matches. */
export const countRows = async <Table extends keyof Database>(
  query: SelectQueryBuilder<Database, Table, object>,
) =>
  Number(
    (
      await query
        .select((eb) => eb.fn.countAll().as("count"))
        .executeTakeFirstOrThrow()
    ).count,
  );
