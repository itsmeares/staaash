import { TZDate } from "@date-fns/tz";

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
  for (let day = 0; day < 7; day += 1) {
    if (weekdays.includes(new TZDate(runAt, timeZone).getDay())) return runAt;
    runAt = nextDailyRunAtUtc({ ...daily, now: runAt });
  }
  throw new Error(`No such weekdays: ${weekdays.join(", ")}`);
};
