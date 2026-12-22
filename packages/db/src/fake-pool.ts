import type { Pool } from "pg";

type Answer = (query: string, values: readonly unknown[]) => unknown;

/**
 * Connections for unit tests. Each table answers the queries that start from
 * it with a row, a list of rows, or nothing.
 */
export const fakePool = (tables: Record<string, Answer>) =>
  ({
    connect: async () => ({
      query: async (query: string, values: readonly unknown[]) => {
        const table = /\b(?:from|into|update) "(\w+)"/.exec(query)?.[1];
        const answer = await tables[table ?? ""]?.(query, values);
        const rows = [answer ?? []].flat();
        return {
          command: query.split(" ", 1)[0]!.toUpperCase(),
          rowCount: rows.length,
          rows,
        };
      },
      release: () => {},
    }),
  }) as unknown as Pool;
