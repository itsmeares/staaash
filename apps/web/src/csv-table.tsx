import { parseCsv } from "./text-editing";

// Every cell is a page element, so a big or very wide file shows its start;
// the rest is in Source.
const MAX_ROWS = 1000;
const MAX_COLUMNS = 200;
const MAX_CELLS = 100_000;

/** A CSV or TSV file as a read-only table, first row as the header. */
export default function CsvTable({
  name,
  text,
  partial,
}: {
  name: string;
  text: string;
  /** Only the start of the file is loaded. */
  partial: boolean;
}) {
  const parsed = parseCsv(text, name, MAX_ROWS);
  const widest = parsed.rows.reduce(
    (most, row) => Math.max(most, row.length),
    0,
  );
  const columns = Math.min(widest, MAX_COLUMNS);
  const rows = parsed.rows.slice(
    0,
    Math.floor(MAX_CELLS / Math.max(columns, 1)),
  );
  const cut =
    parsed.truncated || rows.length < parsed.rows.length || columns < widest;
  const [header = [], ...body] = rows;
  const cells = (row: string[]) =>
    Array.from({ length: columns }, (_, at) => row[at] ?? "");
  if (rows.length === 0)
    return <p className="m-0 p-6 text-muted-foreground">This file is empty.</p>;
  return (
    <div className="min-h-0 flex-1 overflow-auto" data-csv-table>
      <table className="border-collapse text-label tabular-nums">
        <thead className="sticky top-0 bg-card">
          <tr>
            {cells(header).map((cell, at) => (
              <th
                className="border-b border-border px-3 py-2 text-left font-semibold whitespace-pre"
                key={at}
                scope="col"
              >
                {cell}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {body.map((row, index) => (
            <tr key={index}>
              {cells(row).map((cell, at) => (
                <td
                  className="border-b border-border px-3 py-1.5 whitespace-pre"
                  key={at}
                >
                  {cell}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
      {cut || partial ? (
        <p className="m-0 px-3 py-3 text-label text-muted-foreground">
          Showing the first {(rows.length - 1).toLocaleString()} rows
          {columns < widest ? ` and ${columns} columns` : ""}. Source has the
          rest.
        </p>
      ) : null}
    </div>
  );
}
