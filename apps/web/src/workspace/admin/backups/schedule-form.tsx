import { useState } from "react";

import {
  SaveBar,
  SettingsCard,
  SettingsRow,
  SettingsText,
} from "@/components/settings-layout";
import { api, read } from "@/lib/api";
import { AdminGroup } from "@/src/workspace/admin/admin-panel";
import { toastManager } from "@staaash/ui/components/toast";
import { UnitField } from "@staaash/ui/components/unit-field";

import { DaysSelect } from "./days-select";
import { useBackupAction, type BackupsData } from "./use-backup-action";

type Settings = Omit<BackupsData["settings"], "timeZone">;

const MOST_KEPT = 365;

/** What is left of a draft once these values are saved. */
const without = (draft: Partial<Settings>, saved: Partial<Settings>) =>
  Object.fromEntries(
    Object.entries(draft).filter(
      ([key, value]) => String(value) !== String(saved[key as keyof Settings]),
    ),
  ) as Partial<Settings>;

/** When backups run and how many stay. Changes wait for Save. */
export function ScheduleForm({
  settings: { timeZone, ...saved },
  isOwner,
}: {
  settings: BackupsData["settings"];
  isOwner: boolean;
}) {
  const act = useBackupAction();
  const [draft, setDraft] = useState<Partial<Settings>>({});
  const [saving, setSaving] = useState(false);
  // Bumped on Discard, so the number field shows the saved value again.
  const [version, setVersion] = useState(0);
  const { weekdays, runTime, keep } = { ...saved, ...draft };
  const changes = without(draft, saved);
  const invalid = keep < 1 || keep > MOST_KEPT;
  const set = (change: Partial<Settings>) =>
    setDraft((latest) => ({ ...latest, ...change }));

  const save = async () => {
    setSaving(true);
    const isSaved = await act(() =>
      read(api.api.admin.backups.settings.$put({ json: changes })),
    );
    setSaving(false);
    if (!isSaved) return;
    // Something typed while it was saving stays a draft.
    setDraft((latest) => without(latest, changes));
    toastManager.add({ title: "Saved", type: "success", timeout: 1500 });
  };

  return (
    // Admins can look, only the owner changes it.
    <fieldset className="contents" disabled={!isOwner}>
      <AdminGroup title="Automatic backups">
        <SettingsCard>
          <SettingsRow
            changed={"weekdays" in changes}
            htmlFor="backup-days"
            label="Back up"
          >
            <DaysSelect
              id="backup-days"
              value={weekdays}
              onChange={(days) => set({ weekdays: days })}
            />
          </SettingsRow>
          <SettingsRow
            changed={"runTime" in changes}
            hint={timeZone}
            htmlFor="backup-time"
            label="Time"
          >
            <SettingsText
              id="backup-time"
              type="time"
              value={runTime}
              onChange={(event) =>
                event.target.value && set({ runTime: event.target.value })
              }
            />
          </SettingsRow>
          <SettingsRow
            changed={"keep" in changes}
            error={
              invalid ? `Pick a number from 1 to ${MOST_KEPT}.` : undefined
            }
            hint="Older ones are deleted"
            htmlFor="backup-keep"
            label="Keep the last"
          >
            <UnitField
              id="backup-keep"
              invalid={invalid}
              key={`${version}:${saved.keep}`}
              name="keep"
              units={[{ label: keep === 1 ? "backup" : "backups", factor: 1 }]}
              value={String(keep)}
              onChange={(value) => set({ keep: Number(value) })}
            />
          </SettingsRow>
        </SettingsCard>
      </AdminGroup>
      {Object.keys(changes).length ? (
        <SaveBar
          pending={{
            saving,
            invalid,
            onDiscard: () => {
              setDraft({});
              setVersion((count) => count + 1);
            },
            onSave: () => void save(),
          }}
        />
      ) : null}
    </fieldset>
  );
}
