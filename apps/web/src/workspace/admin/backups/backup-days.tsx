import { useState } from "react";

import { useTime } from "@/components/time-provider";
import { formatBytes } from "@/lib/format-bytes";
import {
  formatClock,
  formatDate,
  formatDateTime,
  formatShortDate,
  groupByDate,
} from "@/lib/time";
import { plural } from "@/lib/plural";
import { cn } from "@staaash/ui/utils";

import type { Drive } from "./drive-line";

type Backup = Drive["backups"][number];

/** What one backup holds, and where to find its files. */
function BackupFacts({ backup, drive }: { backup: Backup; drive: string }) {
  const { timeZone, clock } = useTime();
  const facts = [
    ["Made", formatDateTime(backup.finishedAt, timeZone, clock)],
    ["Files", backup.fileCount.toLocaleString("en-GB")],
    ["Size", formatBytes(backup.sizeBytes)],
    ["Added to the drive", formatBytes(backup.addedBytes)],
  ];
  return (
    <div className="mt-1.5 grid gap-3 text-meta">
      <dl className="m-0 grid grid-cols-2 gap-x-6 gap-y-3 sm:grid-cols-4">
        {facts.map(([term, value]) => (
          <div className="grid gap-0.5" key={term}>
            <dt className="text-label text-muted-foreground">{term}</dt>
            <dd className="m-0 font-medium tabular-nums">{value}</dd>
          </div>
        ))}
      </dl>
      {backup.problems.length ? (
        <details className="text-warning-foreground">
          <summary className="cursor-pointer">
            {plural(backup.problems.length, "file")} had a problem
          </summary>
          <ul className="m-0 mt-1.5 grid list-none gap-1 p-0 wrap-anywhere text-muted-foreground">
            {backup.problems.map((problem, index) => (
              // The list never changes, and Locked files all read the same.
              <li key={index}>{problem}</li>
            ))}
          </ul>
        </details>
      ) : null}
      <p className="m-0 text-muted-foreground">
        To get a file back, open the folder{" "}
        <span className="text-foreground">{backup.name}</span> on {drive} and
        copy the file out.
      </p>
    </div>
  );
}

const TILE =
  "relative grid min-w-14 cursor-pointer content-start justify-items-center rounded-lg border border-border bg-background/40 px-2 py-2 leading-none outline-none hover:bg-hover focus-visible:ring-2 focus-visible:ring-ring";

function DayTile({
  backup,
  showsTime,
  isPicked,
  onPick,
}: {
  backup: Backup;
  showsTime: boolean;
  isPicked: boolean;
  onPick: () => void;
}) {
  const { now, timeZone, clock } = useTime();
  const [day, month, year] = formatShortDate(
    backup.finishedAt,
    now,
    timeZone,
  ).split(" ");
  return (
    <button
      aria-label={`${formatDateTime(backup.finishedAt, timeZone, clock)}${backup.problems.length ? ", with problems" : ""}`}
      aria-pressed={isPicked}
      className={cn(
        TILE,
        isPicked && "border-primary/60 bg-primary/14 hover:bg-primary/14",
      )}
      type="button"
      onClick={onPick}
    >
      <span className="font-heading text-xl font-medium tabular-nums">
        {day}
      </span>
      <span className="mt-1 text-label text-muted-foreground">
        {year ? `${month} \u2019${year.slice(2)}` : month}
      </span>
      {showsTime ? (
        <span className="mt-1.5 text-label tabular-nums">
          {formatClock(backup.finishedAt, timeZone, clock)}
        </span>
      ) : null}
      {backup.problems.length ? (
        <span className="absolute end-1.5 top-1.5 size-1.5 rounded-full bg-warning" />
      ) : null}
    </button>
  );
}

// One line of them on a wide screen.
const NEWEST = 14;

/** Every backup as a day to go back to, like the leaves of a calendar. */
export function BackupDays({ drive }: { drive: Drive }) {
  const { now, timeZone } = useTime();
  const [picked, setPicked] = useState<string | null>(null);
  const [showsAll, setShowsAll] = useState(false);
  const dayOf = (backup: Backup) => formatDate(backup.finishedAt, timeZone);
  const days = drive.backups.map(dayOf);
  const sharesDay = (backup: Backup) =>
    days.indexOf(dayOf(backup)) !== days.lastIndexOf(dayOf(backup));
  const newest = drive.backups.slice(0, NEWEST);
  const older = drive.backups.slice(NEWEST);
  const groups = [
    { label: null, items: newest },
    ...(showsAll
      ? groupByDate(older, ({ finishedAt }) => finishedAt, now, timeZone)
      : []),
  ];
  return (
    <div className="grid gap-4">
      {groups.map(({ label, items }) => {
        const backup = items.find(({ name }) => name === picked);
        return (
          <section className="grid gap-2.5" key={label}>
            {label ? (
              <h3 className="m-0 font-sans text-label text-muted-foreground">
                {label}
              </h3>
            ) : null}
            <div className="flex flex-wrap gap-1.5">
              {items.map((each) => (
                <DayTile
                  backup={each}
                  isPicked={each === backup}
                  key={each.name}
                  showsTime={sharesDay(each)}
                  onPick={() => setPicked(each === backup ? null : each.name)}
                />
              ))}
              {older.length && !showsAll ? (
                <button
                  className={cn(TILE, "border-dashed bg-transparent")}
                  type="button"
                  onClick={() => setShowsAll(true)}
                >
                  <span className="font-heading text-xl font-medium tabular-nums">
                    {older.length}
                  </span>
                  <span className="mt-1 text-label text-muted-foreground">
                    older
                  </span>
                </button>
              ) : null}
            </div>
            {backup ? <BackupFacts backup={backup} drive={drive.name} /> : null}
          </section>
        );
      })}
    </div>
  );
}
