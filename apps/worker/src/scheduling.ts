import { TZDate } from "@date-fns/tz";

import {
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
