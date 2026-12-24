import { TZDate } from "@date-fns/tz";
import { addDays } from "date-fns";

import {
  normalizeMaintenanceRunTime,
  normalizeTimeZone,
  parseMaintenanceRunTime,
} from "@staaash/config/time-zone";

export type DailyScheduleInput = {
  timeZone: string;
  localTime: string;
  now: Date;
};

export const nextDailyRunAtUtc = ({
  timeZone,
  localTime,
  now,
}: DailyScheduleInput) => {
  const zone = normalizeTimeZone(timeZone);
  const { hour, minute } = parseMaintenanceRunTime(localTime);
  const zonedNow = new TZDate(now.getTime(), zone);
  // Built from the clock time each day: adding a day to a time that the clocks
  // skipped would carry the shift over.
  const daysAhead = (days: number) =>
    new TZDate(
      zonedNow.getFullYear(),
      zonedNow.getMonth(),
      zonedNow.getDate() + days,
      hour,
      minute,
      0,
      0,
      zone,
    ).getTime();
  const today = daysAhead(0);

  return new Date(today > now.getTime() ? today : daysAhead(1));
};

export const nextDailyWindowEndUtc = ({
  timeZone,
  localTime,
  runAt,
}: {
  timeZone: string;
  localTime: string;
  runAt: Date;
}) => {
  const zone = normalizeTimeZone(timeZone);
  const normalizedLocalTime = normalizeMaintenanceRunTime(localTime);
  const { hour, minute } = parseMaintenanceRunTime(normalizedLocalTime);
  const runAtInZone = new TZDate(runAt.getTime(), zone);
  const nextRun = addDays(
    new TZDate(
      runAtInZone.getFullYear(),
      runAtInZone.getMonth(),
      runAtInZone.getDate(),
      hour,
      minute,
      0,
      0,
      zone,
    ),
    1,
  );

  return new Date(nextRun.getTime());
};
