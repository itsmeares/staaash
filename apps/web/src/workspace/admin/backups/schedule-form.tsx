import { useState } from "react";

import {
  SaveBar,
  SettingsCard,
  SettingsRow,
  SettingsText,
} from "@/components/settings-layout";
import { api, read } from "@/lib/api";
import { AdminGroup } from "@/src/workspace/admin/admin-panel";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@staaash/ui/components/select";
import {
  ToggleGroup,
  ToggleGroupItem,
} from "@staaash/ui/components/toggle-group";
import { toastManager } from "@staaash/ui/components/toast";
import { UnitField } from "@staaash/ui/components/unit-field";

import { useBackupAction, type BackupsData } from "./use-backup-action";

type Settings = Omit<BackupsData["settings"], "timeZone">;

const SCHEDULES: Record<string, string> = {
  daily: "Every day",
  weekly: "Every week",
  custom: "Days I pick",
};

// Monday first, with the numbers JavaScript gives them.
const WEEKDAYS = [
  { value: "1", label: "Monday" },
  { value: "2", label: "Tuesday" },
  { value: "3", label: "Wednesday" },
  { value: "4", label: "Thursday" },
  { value: "5", label: "Friday" },
  { value: "6", label: "Saturday" },
  { value: "0", label: "Sunday" },
];

const KEEP = { history: "A history", newest: "Only the newest" };
const DEFAULT_KEEP = { keepDays: 7, keepWeeks: 4, keepMonths: 6 };
const NEWEST_ONLY = { keepDays: 0, keepWeeks: 0, keepMonths: 0 };

const total = ({ keepDays, keepWeeks, keepMonths }: Settings) =>
  keepDays + keepWeeks + keepMonths;

function Choice({
  id,
  value,
  options,
  onChange,
}: {
  id: string;
  value: string;
  options: Record<string, string> | { value: string; label: string }[];
  onChange: (value: string) => void;
}) {
  const items = Array.isArray(options)
    ? options
    : Object.entries(options).map(([key, label]) => ({ value: key, label }));
  return (
    <Select value={value} onValueChange={(next) => onChange(String(next))}>
      <SelectTrigger className="w-full sm:w-50" id={id} size="sm">
        <SelectValue>
          {(current: string) =>
            items.find((item) => item.value === current)?.label
          }
        </SelectValue>
      </SelectTrigger>
      <SelectContent align="end" alignItemWithTrigger={false}>
        {items.map((item) => (
          <SelectItem key={item.value} value={item.value}>
            {item.label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

const KEEP_ROWS = [
  {
    name: "keepDays",
    label: "Daily",
    hint: "Every backup of the newest days",
    unit: "days",
  },
  {
    name: "keepWeeks",
    label: "Weekly",
    hint: "Then one for each week before",
    unit: "weeks",
  },
  {
    name: "keepMonths",
    label: "Monthly",
    hint: "Then one for each month before",
    unit: "months",
  },
] as const;

type CardProps = {
  current: Settings;
  saved: Settings;
  set: (change: Partial<Settings>) => void;
};

const hasNoDays = ({ schedule, weekdays }: Settings) =>
  schedule !== "daily" && !weekdays.length;

function DaysRow({ current, saved, set }: CardProps) {
  const changed = String(current.weekdays) !== String(saved.weekdays);
  if (current.schedule === "daily") return null;
  if (current.schedule === "weekly")
    return (
      <SettingsRow changed={changed} htmlFor="backup-weekday" label="Day">
        <Choice
          id="backup-weekday"
          options={WEEKDAYS}
          value={String(current.weekdays[0])}
          onChange={(day) => set({ weekdays: [Number(day)] })}
        />
      </SettingsRow>
    );
  return (
    <SettingsRow
      changed={changed}
      error={hasNoDays(current) ? "Pick at least one day." : undefined}
      label="Days"
    >
      <ToggleGroup
        multiple
        aria-label="Days"
        className="w-full gap-0 *:flex-1 sm:w-50"
        size="sm"
        value={current.weekdays.map(String)}
        onValueChange={(days) =>
          set({ weekdays: days.map(Number).sort((a, b) => a - b) })
        }
      >
        {WEEKDAYS.map(({ value, label }) => (
          <ToggleGroupItem aria-label={label} key={value} value={value}>
            {label.slice(0, 2)}
          </ToggleGroupItem>
        ))}
      </ToggleGroup>
    </SettingsRow>
  );
}

function WhenCard({ timeZone, ...props }: CardProps & { timeZone: string }) {
  const { current, saved, set } = props;
  return (
    <SettingsCard>
      <SettingsRow
        changed={current.schedule !== saved.schedule}
        htmlFor="backup-schedule"
        label="Back up"
      >
        <Choice
          id="backup-schedule"
          options={SCHEDULES}
          value={current.schedule}
          onChange={(schedule) =>
            set({
              schedule: schedule as Settings["schedule"],
              weekdays:
                schedule === "weekly"
                  ? [current.weekdays[0] ?? 1]
                  : current.weekdays,
            })
          }
        />
      </SettingsRow>
      <DaysRow {...props} />
      <SettingsRow
        changed={current.runTime !== saved.runTime}
        hint={timeZone}
        htmlFor="backup-time"
        label="Time"
      >
        <SettingsText
          id="backup-time"
          type="time"
          value={current.runTime}
          onChange={(event) =>
            event.target.value && set({ runTime: event.target.value })
          }
        />
      </SettingsRow>
    </SettingsCard>
  );
}

function KeepCard({ current, saved, set }: CardProps) {
  const isHistory = total(current) > 0;
  return (
    <SettingsCard>
      <SettingsRow
        changed={isHistory !== total(saved) > 0}
        hint={
          isHistory
            ? `Up to ${total(current)} backups on each drive. Files that didn't change are stored once.`
            : "The one before is deleted after each new backup"
        }
        htmlFor="backup-keep"
        label="Keep"
      >
        <Choice
          id="backup-keep"
          options={KEEP}
          value={isHistory ? "history" : "newest"}
          onChange={(keep) =>
            set(keep === "newest" ? NEWEST_ONLY : DEFAULT_KEEP)
          }
        />
      </SettingsRow>
      {isHistory
        ? KEEP_ROWS.map(({ name, label, hint, unit }) => (
            <SettingsRow
              changed={current[name] !== saved[name]}
              hint={hint}
              htmlFor={`backup-${name}`}
              key={name}
              label={label}
            >
              <UnitField
                id={`backup-${name}`}
                name={name}
                units={[{ label: unit, factor: 1 }]}
                value={String(current[name])}
                onChange={(value) => set({ [name]: Number(value) })}
              />
            </SettingsRow>
          ))
        : null}
    </SettingsCard>
  );
}

const sameSettings = (a: Settings, b: Settings) =>
  JSON.stringify(a) === JSON.stringify(b);

/** When backups run and which ones stay. Changes wait for Save. */
export function ScheduleForm({
  settings: { timeZone, ...saved },
  isOwner,
}: {
  settings: BackupsData["settings"];
  isOwner: boolean;
}) {
  const act = useBackupAction();
  const [draft, setDraft] = useState<Settings | null>(null);
  const [saving, setSaving] = useState(false);
  // Bumped when the draft is dropped, so number fields show the saved values.
  const [version, setVersion] = useState(0);
  const current = draft ?? saved;
  const drop = () => {
    setDraft(null);
    setVersion((count) => count + 1);
  };

  const save = async () => {
    setSaving(true);
    const isSaved = await act(() =>
      read(api.api.admin.backups.settings.$put({ json: current })),
    );
    setSaving(false);
    if (!isSaved) return;
    drop();
    toastManager.add({ title: "Saved", type: "success", timeout: 1500 });
  };

  const card: CardProps = {
    current,
    saved,
    set: (change) => setDraft({ ...current, ...change }),
  };
  return (
    // Admins can look, only the owner changes it.
    <fieldset className="contents" disabled={!isOwner}>
      <AdminGroup title="Schedule">
        <WhenCard {...card} timeZone={timeZone} />
      </AdminGroup>
      <AdminGroup title="Old backups">
        <KeepCard {...card} key={version} />
      </AdminGroup>
      {sameSettings(current, saved) ? null : (
        <SaveBar
          pending={{
            saving: saving || hasNoDays(current),
            onDiscard: drop,
            onSave: () => void save(),
          }}
        />
      )}
    </fieldset>
  );
}
