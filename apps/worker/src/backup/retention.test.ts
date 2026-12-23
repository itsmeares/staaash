import { describe, expect, it } from "vite-plus/test";

import { backupsToKeep, type KeepRules } from "./retention.js";

const DEFAULTS: KeepRules = { days: 7, weeks: 4, months: 6 };
const at = (time: string) => ({ finishedAt: new Date(time) });

const daily = (count: number, last = "2026-12-23T03:00:00Z") =>
  Array.from({ length: count }, (_, index) => ({
    finishedAt: new Date(new Date(last).getTime() - index * 86_400_000),
  }));

const kept = (
  backups: { finishedAt: Date }[],
  rules = DEFAULTS,
  timeZone = "UTC",
) =>
  [...backupsToKeep(backups, rules, timeZone)]
    .map(({ finishedAt }) => finishedAt.toISOString().slice(0, 10))
    .sort()
    .reverse();

describe("backupsToKeep", () => {
  it("keeps 7 days, then 4 weeks, then 6 months of daily backups", () => {
    const dates = kept(daily(400));
    expect(dates).toHaveLength(17);
    expect(dates.slice(0, 7)).toEqual([
      "2026-12-23",
      "2026-12-22",
      "2026-12-21",
      "2026-12-20",
      "2026-12-19",
      "2026-12-18",
      "2026-12-17",
    ]);
  });

  it("settles at the same 17 when it runs after every backup", () => {
    let backups: { finishedAt: Date }[] = [];
    for (const next of daily(400).reverse()) {
      backups = [...backupsToKeep([...backups, next], DEFAULTS, "UTC")];
      expect(backups.length).toBeLessThanOrEqual(17);
    }
    const oldest = Math.min(...backups.map((b) => b.finishedAt.getTime()));
    // The point of the months: one backup from about half a year ago is left.
    expect(new Date("2026-12-23").getTime() - oldest).toBeGreaterThan(
      150 * 86_400_000,
    );
  });

  it("keeps only the newest when every number is zero", () => {
    expect(kept(daily(10), { days: 0, weeks: 0, months: 0 })).toEqual([
      "2026-12-23",
    ]);
  });

  it("keeps the newest however old it is, and several from one day", () => {
    expect(kept([at("2020-01-01T00:00:00Z")])).toEqual(["2020-01-01"]);
    expect(
      kept([at("2026-12-23T03:00:00Z"), at("2026-12-23T15:00:00Z")]),
    ).toHaveLength(2);
  });

  it("does not drop old backups because the drive was away", () => {
    expect(
      kept([at("2026-12-23T03:00:00Z"), ...daily(6, "2026-06-01T03:00:00Z")]),
    ).toHaveLength(7);
  });

  it("counts days in the drive's own time zone", () => {
    // 23:30 and 00:30 in Istanbul are two days there and one day in UTC.
    const pair = [at("2026-12-22T20:30:00Z"), at("2026-12-22T21:30:00Z")];
    const oneDay = { days: 1, weeks: 0, months: 0 };
    expect(kept(pair, oneDay, "UTC")).toHaveLength(2);
    expect(kept(pair, oneDay, "Europe/Istanbul")).toHaveLength(1);
  });

  it("keeps nothing of an empty list", () => {
    expect(kept([])).toEqual([]);
  });
});
