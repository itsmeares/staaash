import type { InferResponseType } from "hono/client";

import type { api } from "../../lib/api";

export type BackupsView = InferResponseType<
  typeof api.api.views.admin.backups.$get,
  200
>;
type Drive = BackupsView["drives"][number];

const GB = 1024 ** 3;
export const DAY_MS = 24 * 60 * 60 * 1000;
/** How long a sample backup takes, and what it copies. */
export const RUN_MS = 12_000;
export const RUN_BYTES = Math.round(6.4 * GB);

const at = (daysAgo: number) => {
  const date = new Date(Date.now() - daysAgo * DAY_MS);
  date.setUTCHours(3, 12, 0, 0);
  return date.toISOString();
};

export const sampleBackup = (daysAgo: number, addedBytes: number) => ({
  name: at(daysAgo).slice(0, 19).replace("T", "_").replaceAll(":", "-"),
  finishedAt: at(daysAgo),
  fileCount: 2_395 - daysAgo,
  sizeBytes: 238 * GB - daysAgo * 0.4 * GB,
  addedBytes,
  problems: [] as string[],
});

const drive = (name: string, change: Partial<Drive>): Drive => ({
  name,
  enabled: false,
  status: "ready",
  freeBytes: String(612 * GB),
  totalBytes: String(1000 * GB),
  usedBytes: "0",
  neededBytes: String(238 * GB),
  keepFreeBytes: String(25 * GB),
  sameDisk: false,
  tooSmall: false,
  lastError: null,
  lastFailedAt: null,
  backups: [],
  ...change,
});

/** The sample drives: two in use, and with a problem in the error state. */
export const sampleBackups = (
  scenario: string,
  sampleDisk: { freeBytes: string; capacityBytes: string },
) => {
  const history = [
    [1, 1.2],
    [2, 0.3],
    [3, 0],
    [4, 4.1],
    [5, 0.2],
    [6, 0.8],
    [7, 0.1],
    [14, 2.6],
    [21, 9.4],
    [45, 214],
  ].map(([days, gb]) => sampleBackup(days!, gb! * GB));
  const failing = scenario === "error";
  if (failing)
    history[0]!.problems = [
      "Missing on your drive: files/sample-owner/Trips/2019/IMG_2041.jpg",
      "Damaged on your drive: files/sample-owner/Music/old mix.mp3",
    ];
  return {
    startedAt: null as number | null,
    settings: {
      schedule: "daily",
      weekdays: [1],
      runTime: "03:00",
      keepDays: 7,
      keepWeeks: 4,
      keepMonths: 6,
      timeZone: "UTC",
    } as BackupsView["settings"],
    drives:
      scenario === "empty"
        ? []
        : [
            drive("blue-drive", {
              enabled: true,
              backups: history,
              usedBytes: String(251 * GB),
            }),
            failing
              ? drive("garage", {
                  enabled: true,
                  status: "missing",
                  backups: history.slice(3),
                  usedBytes: String(243 * GB),
                  lastError:
                    "The drive is not there. Plug it in. If it already is, restart the Staaash worker.",
                  lastFailedAt: at(0),
                })
              : drive("garage", {
                  freeBytes: String(388 * GB),
                  totalBytes: String(500 * GB),
                }),
            drive("same-disk", {
              sameDisk: true,
              freeBytes: String(sampleDisk.freeBytes),
              totalBytes: String(sampleDisk.capacityBytes),
              neededBytes: String(RUN_BYTES),
            }),
            drive("old-stick", {
              tooSmall: true,
              freeBytes: String(29 * GB),
              totalBytes: String(32 * GB),
              keepFreeBytes: String(3.2 * GB),
            }),
          ],
  };
};
