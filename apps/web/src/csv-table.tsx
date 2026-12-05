import { parseCsv } from "./text-editing";

// Every cell is a page element, so a big file shows its start; the rest is
// in Source.
const MAX_ROWS = 1000;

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
  const { rows, truncated } = parseCsv(text, name, MAX_ROWS);
  const [header = [], ...body] = rows;
  const columns = Math.max(0, ...rows.map((row) => row.length));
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
      {truncated || partial ? (
        <p className="m-0 px-3 py-3 text-label text-muted-foreground">
          Showing the first {(rows.length - 1).toLocaleString()} rows. Source
          has the rest.
        </p>
      ) : null}
    </div>
  );
}
