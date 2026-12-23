import { z } from "zod";

import { isValidMaintenanceRunTime } from "@staaash/config/time-zone";

const keepSetting = (max: number) => z.number().int().min(0).max(max);

/**
 * Only what the owner changed. A page that was open for a while must not put
 * back an older answer to "how many backups to keep".
 */
export const backupSettingsSchema = z
  .object({
    schedule: z.enum(["daily", "weekly", "custom"]),
    // 0 is Sunday, as in JavaScript.
    weekdays: z
      .array(z.number().int().min(0).max(6))
      .min(1, "Pick at least one day.")
      .transform((days) => [...new Set(days)].sort((a, b) => a - b)),
    runTime: z.string().refine(isValidMaintenanceRunTime, "Enter a time."),
    keepDays: keepSetting(365),
    keepWeeks: keepSetting(520),
    keepMonths: keepSetting(120),
  })
  .partial();

export type BackupSettings = Required<z.infer<typeof backupSettingsSchema>>;
