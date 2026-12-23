import {
  DAY_MS,
  RUN_BYTES,
  RUN_MS,
  sampleBackup,
  type BackupsView,
} from "./backup-samples";
import type { State } from "./state";

/** Moves the sample run along, and adds its backup once it is through. */
const settleRun = (state: State) => {
  const { backups } = state;
  if (!backups.startedAt || Date.now() - backups.startedAt < RUN_MS) return;
  backups.startedAt = null;
  const now = new Date().toISOString();
  for (const target of backups.drives)
    if (target.enabled && target.status === "ready")
      target.backups.unshift({
        ...sampleBackup(0, RUN_BYTES),
        name: now.slice(0, 19).replace("T", "_").replaceAll(":", "-"),
        finishedAt: now,
      });
};

export function backupsView(state: State): BackupsView {
  settleRun(state);
  const { startedAt, settings, drives } = state.backups;
  const next = new Date(Date.now() + DAY_MS);
  const [hour, minute] = settings.runTime.split(":").map(Number);
  next.setUTCHours(hour!, minute!, 0, 0);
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
    nextRunAt: active.length ? next.toISOString() : null,
  };
}

export function backupsStatus(state: State) {
  const active = state.backups.drives.filter(({ enabled }) => enabled);
  if (!active.length) return null;
  return {
    failing: active
      .filter(({ status, lastError }) => status !== "ready" || lastError)
      .map(({ name, lastError }) => ({ name, reason: lastError ?? "" })),
    fileProblems: active[0]!.backups[0]?.problems.length ?? 0,
    lastFinishedAt: active[0]!.backups[0]?.finishedAt ?? null,
  };
}
