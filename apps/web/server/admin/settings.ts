import type { z } from "zod";

import { getPrisma } from "@staaash/db/client";
import { scheduleFileTextRead } from "@staaash/db/file-text";
import { notifyUpdateStateChanged } from "@staaash/db/instance";

import {
  ownerOnboardingSettingsSchema,
  settingsSchema,
  toSettingsValues,
  type SettingsActionState,
  type SettingsField,
} from "@/server/admin/settings-schema";
import { enqueueAdminUpdateCheck } from "@/server/admin/updates";

const DAY_MS = 24 * 60 * 60 * 1000;

// Validation, save and the follow-up jobs each setting change needs.
// fallow-ignore-next-line complexity
export async function saveSystemSettings(
  raw: Record<string, unknown>,
): Promise<SettingsActionState> {
  const parsed = settingsSchema.safeParse(raw);

  if (!parsed.success) {
    const fieldErrors: SettingsActionState["fieldErrors"] = {};
    for (const issue of parsed.error.issues) {
      const field = issue.path[0] as SettingsField;
      fieldErrors[field] ??= issue.message;
    }
    return { fieldErrors };
  }

  const { instanceName, ...settings } = parsed.data;
  const db = getPrisma();
  const previous = await db.systemSettings.findUnique({
    where: { id: "singleton" },
  });

  // Fewer trash days delete older trash for good at the next cleanup.
  if (
    previous &&
    settings.trashRetentionDays < previous.trashRetentionDays &&
    raw.confirmTrashCleanup !== "yes"
  ) {
    const cutoff = (days: number) => new Date(Date.now() - days * DAY_MS);
    const expiring = await db.file.count({
      where: {
        deletedAt: {
          lte: cutoff(settings.trashRetentionDays),
          gt: cutoff(previous.trashRetentionDays),
        },
      },
    });
    if (expiring > 0) return { confirmTrashCleanup: expiring };
  }
  await db.$transaction([
    db.systemSettings.upsert({
      where: { id: "singleton" },
      create: { id: "singleton", ...settings },
      update: settings,
    }),
    db.instance.update({
      where: { id: "singleton" },
      data: { name: instanceName },
    }),
  ]);

  // A new channel or repository, or checks switched back on: check right away.
  if (
    settings.updateCheckEnabled &&
    (previous?.updateChannel !== settings.updateChannel ||
      previous?.updateCheckRepository !== settings.updateCheckRepository ||
      previous?.updateCheckEnabled === false)
  ) {
    await enqueueAdminUpdateCheck();
  }
  // Open pages show the switch and channel too, and a check may never run.
  await notifyUpdateStateChanged();
  // New scan choices start scanning now instead of at the next run.
  if (
    previous?.ocrMode !== settings.ocrMode ||
    previous?.ocrLanguages.join() !== settings.ocrLanguages.join()
  ) {
    await scheduleFileTextRead();
  }

  return { success: true, values: toSettingsValues(parsed.data) };
}

export async function saveOwnerOnboardingSettings(
  input: z.input<typeof ownerOnboardingSettingsSchema>,
) {
  const data = ownerOnboardingSettingsSchema.parse(input);
  await getPrisma().systemSettings.upsert({
    where: { id: "singleton" },
    create: { id: "singleton", ...data },
    update: data,
  });
}
