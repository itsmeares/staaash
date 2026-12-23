import { expect, it } from "vite-plus/test";

import { nextWeekdayRunAtUtc } from "./schedule.js";

const next = (
  now: string,
  weekdays: number[],
  timeZone = "Europe/London",
  localTime = "03:00",
) =>
  nextWeekdayRunAtUtc({
    now: new Date(now),
    weekdays,
    timeZone,
    localTime,
  }).toISOString();

it("runs tomorrow when every day is picked", () => {
  expect(next("2026-12-23T04:00:00Z", [0, 1, 2, 3, 4, 5, 6])).toBe(
    "2026-12-24T03:00:00.000Z",
  );
});

it("waits for the next picked weekday", () => {
  // 23 December 2026 is a Wednesday.
  expect(next("2026-12-23T04:00:00Z", [1])).toBe("2026-12-28T03:00:00.000Z");
  expect(next("2026-12-23T04:00:00Z", [1, 5])).toBe("2026-12-25T03:00:00.000Z");
  expect(next("2026-12-23T02:00:00Z", [3])).toBe("2026-12-23T03:00:00.000Z");
});

it("keeps the clock time when summer time starts in between", () => {
  // The clocks go forward on Sunday 28 March 2027.
  expect(next("2027-03-26T04:00:00Z", [1])).toBe("2027-03-29T02:00:00.000Z");
  // 01:30 does not exist that Sunday. Monday has it again.
  expect(next("2027-03-26T04:00:00Z", [1], undefined, "01:30")).toBe(
    "2027-03-29T00:30:00.000Z",
  );
});
