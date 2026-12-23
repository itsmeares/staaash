import { TZDate } from "@date-fns/tz";
import { getISOWeek, getISOWeekYear } from "date-fns";

export type KeepRules = { days: number; weeks: number; months: number };

/**
 * Which backups to keep. Every backup of the newest `days` days that have one
 * stays. After those, the newest of each week, and after those, the newest of
 * each month. Days without a backup count for nothing, so a drive that was
 * away for a month does not lose its history. The newest one always stays.
 */
export const backupsToKeep = <T extends { finishedAt: Date }>(
  backups: T[],
  { days, weeks, months }: KeepRules,
  timeZone: string,
) => {
  const newestFirst = [...backups].sort(
    (a, b) => b.finishedAt.getTime() - a.finishedAt.getTime(),
  );
  const keep = new Set(newestFirst.slice(0, 1));
  let rest = newestFirst;

  const keepPeriods = (
    count: number,
    periodOf: (date: TZDate) => string,
    everyOne: boolean,
  ) => {
    const seen = new Set<string>();
    const later: T[] = [];
    for (const backup of rest) {
      const period = periodOf(new TZDate(backup.finishedAt, timeZone));
      if (seen.has(period)) {
        if (everyOne) keep.add(backup);
      } else if (seen.size < count) {
        seen.add(period);
        keep.add(backup);
      } else {
        later.push(backup);
      }
    }
    rest = later;
  };

  keepPeriods(
    days,
    (date) => `${date.getFullYear()}-${date.getMonth()}-${date.getDate()}`,
    true,
  );
  keepPeriods(
    weeks,
    (date) => `${getISOWeekYear(date)}-${getISOWeek(date)}`,
    false,
  );
  keepPeriods(
    months,
    (date) => `${date.getFullYear()}-${date.getMonth()}`,
    false,
  );
  return keep;
};
