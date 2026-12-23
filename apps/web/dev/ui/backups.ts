import {
  DAY_MS,
  RUN_BYTES,
  RUN_MS,
  sampleBackup,
  type BackupsView,
} from "./backup-samples";
import type { State } from "./state";

type Target = BackupsView["drives"][number];

const addBackup = (target: Target, keepsHistory: boolean) => {
  const now = new Date().toISOString();
  const backup = sampleBackup(0, RUN_BYTES);
  if (!target.backups.length) backup.addedBytes = backup.sizeBytes;
  target.backups.unshift({
    ...backup,
    name: now.slice(0, 19).replace("T", "_").replaceAll(":", "-"),
    finishedAt: now,
  });
  if (!keepsHistory) target.backups.length = 1;
  target.usedBytes = String(Number(target.usedBytes) + backup.addedBytes);
  target.freeBytes = String(Number(target.freeBytes) - backup.addedBytes);
};

/** Moves the sample run along, and adds its backup once it is through. */
const settleRun = ({ backups }: State) => {
  if (!backups.startedAt || Date.now() - backups.startedAt < RUN_MS) return;
  backups.startedAt = null;
  const { keepDays, keepWeeks, keepMonths } = backups.settings;
  for (const target of backups.drives)
    if (target.enabled && target.status === "ready")
      addBackup(target, keepDays + keepWeeks + keepMonths > 0);
};

const nextRun = ({ schedule, weekdays, runTime }: BackupsView["settings"]) => {
  const next = new Date();
  const [hour, minute] = runTime.split(":").map(Number);
  next.setUTCHours(hour!, minute!, 0, 0);
  const fits = () =>
    next.getTime() > Date.now() &&
    (schedule === "daily" || weekdays.includes(next.getUTCDay()));
  while (!fits()) next.setTime(next.getTime() + DAY_MS);
  return next;
};

export function backupsView(state: State): BackupsView {
  settleRun(state);
  const { startedAt, settings, drives } = state.backups;
  const active = drives.filter(({ enabled }) => enabled);
  return {
    isOwner: state.userId === "owner",
    isChecking: false,
    isWindows: false,
    settings,
    drives,
    run: startedAt
      ? {
          id: "sample-backup",
          isRunning: true,
          progress: {
            drive: active[0]?.name ?? "blue-drive",
            copiedBytes: Math.round(
              ((Date.now() - startedAt) / RUN_MS) * RUN_BYTES,
            ),
            totalBytes: RUN_BYTES,
          },
        }
      : undefined,
    nextRunAt: active.length ? nextRun(settings).toISOString() : null,
  };
}

export function backupsStatus(state: State) {
  settleRun(state);
  const active = state.backups.drives.filter(({ enabled }) => enabled);
  if (!active.length) return null;
  return {
    failing: active
      .filter(({ status, lastError }) => status !== "ready" || lastError)
      .map(({ name, lastError }) => ({ name, reason: lastError ?? "" })),
    fileProblems: Math.max(
      ...active.map(({ backups }) => backups[0]?.problems.length ?? 0),
    ),
    lastFinishedAt:
      active
        .flatMap(({ backups }) => backups[0]?.finishedAt ?? [])
        .sort()
        .at(-1) ?? null,
  };
}
