import { TZDate } from "@date-fns/tz";
import { addDays } from "date-fns";

import { normalizeTimeZone } from "@staaash/config/time-zone";

import { nextDailyRunAtUtc, type DailyScheduleInput } from "../scheduling.js";

/** The next run on one of these weekdays, 0 being Sunday. Null is every day. */
export const nextWeekdayRunAtUtc = ({
  weekdays,
  ...daily
}: DailyScheduleInput & { weekdays: number[] | null }) => {
  const timeZone = normalizeTimeZone(daily.timeZone);
  let runAt = nextDailyRunAtUtc(daily);
  if (!weekdays?.length) return runAt;
  while (!weekdays.includes(new TZDate(runAt, timeZone).getDay()))
    runAt = new Date(addDays(new TZDate(runAt, timeZone), 1).getTime());
  return runAt;
};
