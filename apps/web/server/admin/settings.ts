import type { z } from "zod";

import {
  type Database,
  type Db,
  getDb,
  type Updateable,
} from "@staaash/db/client";
import { forgetPlannedBackup } from "@staaash/db/backups";
import { scheduleFileTextRead } from "@staaash/db/file-text";
import { notifyUpdateStateChanged } from "@staaash/db/instance";

import {
  ownerOnboardingSettingsSchema,
  settingsSchema,
  toSettingsValues,
  type SettingsActionState,
  type SettingsField,
} from "@/server/admin/settings-schema";
import { UPDATE_CHECK_JOB_KIND } from "@staaash/db/jobs";
import { enqueueAdminJob } from "@/server/admin/jobs";

const DAY_MS = 24 * 60 * 60 * 1000;

const saveSettings = (
  db: Db,
  settings: Updateable<Database["SystemSettings"]>,
) =>
  db
    .insertInto("SystemSettings")
    .values({ ...settings, id: "singleton" })
    .onConflict((conflict) => conflict.column("id").doUpdateSet(settings))
    .execute();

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
  const db = getDb();
  const previous = await db
    .selectFrom("SystemSettings")
    .selectAll()
    .where("id", "=", "singleton")
    .executeTakeFirst();

  // Fewer trash days delete older trash for good at the next cleanup.
  if (
    previous &&
    settings.trashRetentionDays < previous.trashRetentionDays &&
    raw.confirmTrashCleanup !== "yes"
  ) {
    const cutoff = (days: number) => new Date(Date.now() - days * DAY_MS);
    const expiring = Number(
      (
        await db
          .selectFrom("File")
          .select((eb) => eb.fn.countAll().as("count"))
          .where("deletedAt", "<=", cutoff(settings.trashRetentionDays))
          .where("deletedAt", ">", cutoff(previous.trashRetentionDays))
          .executeTakeFirstOrThrow()
      ).count,
    );
    if (expiring > 0) return { confirmTrashCleanup: expiring };
  }
  await db.transaction().execute(async (tx) => {
    await saveSettings(tx, settings);
    await tx
      .updateTable("Instance")
      .set({ name: instanceName })
      .where("id", "=", "singleton")
      .returning("id")
      .executeTakeFirstOrThrow();
  });

  // A new channel or repository, or checks switched back on: check right away.
  if (
    settings.updateCheckEnabled &&
    (previous?.updateChannel !== settings.updateChannel ||
      previous?.updateCheckRepository !== settings.updateCheckRepository ||
      previous?.updateCheckEnabled === false)
  ) {
    await enqueueAdminJob(UPDATE_CHECK_JOB_KIND);
  }
  // Backup times are in the drive's time zone.
  if (previous?.timeZone !== settings.timeZone) await forgetPlannedBackup();
  // Open pages show the switch and channel too, and a check may never run.
  await notifyUpdateStateChanged();
  // New scan choices start scanning now instead of at the next run.
  if (
    previous?.ocrMode !== settings.ocrMode ||
    previous?.ocrLanguages?.join() !== settings.ocrLanguages.join()
  ) {
    await scheduleFileTextRead();
  }

  return {
    success: true,
    values: toSettingsValues({
      ...parsed.data,
      requireTwoStep:
        settings.requireTwoStep ?? previous?.requireTwoStep ?? false,
    }),
  };
}

export async function saveOwnerOnboardingSettings(
  input: z.input<typeof ownerOnboardingSettingsSchema>,
) {
  const data = ownerOnboardingSettingsSchema.parse(input);
  await saveSettings(getDb(), data);
}
