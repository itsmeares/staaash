const ROWS_AT_ONCE = 1_000;

/** One statement takes at most 65,535 values, so a long list goes in parts. */
export const inChunks = <Row>(rows: Row[]) =>
  Array.from({ length: Math.ceil(rows.length / ROWS_AT_ONCE) }, (_, index) =>
    rows.slice(index * ROWS_AT_ONCE, (index + 1) * ROWS_AT_ONCE),
  );
