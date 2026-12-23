import { z } from "zod";

import { isValidMaintenanceRunTime } from "@staaash/config/time-zone";

const keepSetting = (max: number) => z.number().int().min(0).max(max);

export const backupSettingsSchema = z
  .object({
    schedule: z.enum(["daily", "weekly", "custom"]),
    // 0 is Sunday, as in JavaScript.
    weekdays: z
      .array(z.number().int().min(0).max(6))
      .transform((days) => [...new Set(days)].sort((a, b) => a - b)),
    runTime: z.string().refine(isValidMaintenanceRunTime, "Enter a time."),
    keepDays: keepSetting(365),
    keepWeeks: keepSetting(520),
    keepMonths: keepSetting(120),
  })
  .refine(
    ({ schedule, weekdays }) => schedule === "daily" || weekdays.length > 0,
    { message: "Pick at least one day.", path: ["weekdays"] },
  );

export type BackupSettings = z.infer<typeof backupSettingsSchema>;
