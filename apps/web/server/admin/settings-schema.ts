import { z } from "zod";
import { OCR_LANGUAGES, OCR_MODES } from "@staaash/config/ocr";
import {
  DEFAULT_MAINTENANCE_RUN_TIME,
  DEFAULT_TIME_ZONE,
  isValidMaintenanceRunTime,
  isValidTimeZone,
} from "@staaash/config/time-zone";

import { instanceNameSchema } from "@/server/auth/schema";

const integerSetting = (min = 1, max = 2147483647) =>
  z
    .string()
    .trim()
    .min(1, "Enter a whole number.")
    .pipe(
      z.coerce
        .number<string>()
        .int("Enter a whole number.")
        .min(min, `Use ${min} or more.`)
        .max(max, `Use ${max.toLocaleString("en-GB")} or less.`),
    );
const byteSetting = z
  .string()
  .trim()
  .min(1, "Enter a byte limit.")
  .pipe(
    z.coerce
      .bigint<string>()
      .positive("Use at least 1 byte.")
      .max(
        9223372036854775807n,
        "Use 9,223,372,036,854,775,807 bytes or less.",
      ),
  );
const checkboxSetting = z
  .string()
  .optional()
  .transform((value) => value === "on");

export const ownerOnboardingSettingsSchema = z.object({
  mediaPreviewEnabled: z.boolean(),
  mediaPreviewGenerateOnUpload: z.boolean(),
  mediaPreviewGenerateOnFirstView: z.boolean(),
  mediaPreviewGenerateOnShare: z.boolean(),
  updateCheckEnabled: z.boolean(),
  timeZone: z
    .string()
    .trim()
    .default(DEFAULT_TIME_ZONE)
    .refine(isValidTimeZone, "Invalid time zone."),
});

export const settingsSchema = z
  .object({
    // Lives on Instance, not SystemSettings; saveSystemSettings writes both.
    instanceName: instanceNameSchema,
    sessionMaxAgeDays: integerSetting(),
    // Left out when it was not touched, so a page that was open since before it
    // was turned on can't turn it off again.
    requireTwoStep: z
      .string()
      .optional()
      .transform((value) => (value === undefined ? value : value === "on")),
    maxUploadBytes: byteSetting,
    uploadTimeoutMinutes: integerSetting(),
    uploadStagingRetentionHours: integerSetting(),
    resumableMaxReservedBytesPerUser: byteSetting,
    resumableMaxReservedBytesInstance: byteSetting,
    workerHeartbeatMaxAgeSeconds: integerSetting(),
    updateCheckEnabled: checkboxSetting,
    // "auto" follows the running version: release candidates on a pre-release.
    updateChannel: z
      .enum(["auto", "stable", "rc"])
      .default("auto")
      .transform((value) => (value === "auto" ? null : value)),
    updateCheckRepository: z.string().trim(),
    timeZone: z
      .string()
      .trim()
      .default(DEFAULT_TIME_ZONE)
      .refine(isValidTimeZone, "Invalid time zone."),
    maintenanceRunTime: z
      .string()
      .trim()
      .default(DEFAULT_MAINTENANCE_RUN_TIME)
      .refine(isValidMaintenanceRunTime, "Invalid maintenance run time."),
    mediaThumbnailsEnabled: checkboxSetting,
    mediaPreviewEnabled: checkboxSetting,
    mediaPreviewGenerateOnUpload: checkboxSetting,
    mediaPreviewGenerateOnFirstView: checkboxSetting,
    mediaPreviewGenerateOnShare: checkboxSetting,
    mediaPreviewThresholdBytes: byteSetting,
    mediaPreviewRetentionDays: integerSetting(0),
    mediaPreviewMaxHeight: integerSetting(),
    zipArchiveRetentionDays: integerSetting(0),
    fileVersionRetentionDays: integerSetting(1, 3650),
    trashRetentionDays: integerSetting(1, 3650),
    mediaPreviewCrf: integerSetting(0, 51),
    // "auto" picks by the worker's CPU count.
    ocrMode: z
      .enum(["auto", ...OCR_MODES])
      .default("auto")
      .transform((value) => (value === "auto" ? null : value)),
    ocrLanguages: z
      .string()
      .default("eng")
      .transform((value) => [
        ...new Set(value.split(",").map((code) => code.trim())),
      ])
      .pipe(
        z
          .array(z.enum(Object.keys(OCR_LANGUAGES)))
          .min(1, "Pick at least one language."),
      )
      .transform((codes) => codes.sort()),
  })
  .superRefine((value, context) => {
    if (value.resumableMaxReservedBytesPerUser < value.maxUploadBytes) {
      context.addIssue({
        code: "custom",
        message: "Per-user staged bytes must allow one maximum-size upload.",
        path: ["resumableMaxReservedBytesPerUser"],
      });
    }
    if (
      value.resumableMaxReservedBytesInstance <
      value.resumableMaxReservedBytesPerUser
    ) {
      context.addIssue({
        code: "custom",
        message: "Instance staged bytes must be at least the per-user limit.",
        path: ["resumableMaxReservedBytesInstance"],
      });
    }
  });

export type SettingsField = keyof z.infer<typeof settingsSchema>;
export type SettingsValues = Record<SettingsField, string>;
export type SettingsActionState = {
  fieldErrors?: Partial<Record<SettingsField, string>>;
  /** Files the shorter trash days would delete; nothing is saved until confirmed. */
  confirmTrashCleanup?: number;
  success?: boolean;
  values?: SettingsValues;
};

export function toSettingsValues(
  settings: Record<string, unknown>,
): SettingsValues {
  return Object.fromEntries(
    Object.keys(settingsSchema.shape).map((name) => {
      const value = settings[name];
      return [
        name,
        typeof value === "boolean"
          ? value
            ? "on"
            : ""
          : value === null || value === undefined
            ? "auto"
            : Array.isArray(value)
              ? value.join(",")
              : String(value),
      ];
    }),
  ) as SettingsValues;
}

/** What Reset to defaults puts back: the column defaults. */
export const SETTINGS_DEFAULTS: Omit<SettingsValues, "instanceName"> = {
  sessionMaxAgeDays: "30",
  requireTwoStep: "",
  maxUploadBytes: "10737418240",
  uploadTimeoutMinutes: "60",
  uploadStagingRetentionHours: "2",
  resumableMaxReservedBytesPerUser: "21474836480",
  resumableMaxReservedBytesInstance: "107374182400",
  workerHeartbeatMaxAgeSeconds: "120",
  updateCheckEnabled: "on",
  updateChannel: "auto",
  updateCheckRepository: "itsmeares/staaash",
  timeZone: DEFAULT_TIME_ZONE,
  maintenanceRunTime: DEFAULT_MAINTENANCE_RUN_TIME,
  mediaThumbnailsEnabled: "on",
  mediaPreviewEnabled: "on",
  mediaPreviewGenerateOnUpload: "",
  mediaPreviewGenerateOnFirstView: "on",
  mediaPreviewGenerateOnShare: "on",
  mediaPreviewThresholdBytes: "367001600",
  mediaPreviewRetentionDays: "14",
  mediaPreviewMaxHeight: "1080",
  zipArchiveRetentionDays: "7",
  fileVersionRetentionDays: "30",
  trashRetentionDays: "30",
  mediaPreviewCrf: "22",
  ocrMode: "auto",
  ocrLanguages: "eng",
};
