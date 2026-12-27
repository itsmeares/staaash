import { AlertTriangle } from "lucide-react";
import type { ReactNode } from "react";

import { confirmAction } from "@/components/confirm-dialog";
import { useTime } from "@/components/time-provider";
import { api, read } from "@/lib/api";
import { formatBytes } from "@/lib/format-bytes";
import { formatNearTime } from "@/lib/time";
import { Bar, FREE, OTHER } from "@/src/workspace/admin/space-panel";
import { Switch } from "@staaash/ui/components/switch";
import { cn } from "@staaash/ui/utils";

import { useBackupAction, type BackupsData } from "./use-backup-action";

export type Drive = BackupsData["drives"][number];

function Note({
  tone,
  children,
}: {
  tone: "warning" | "error";
  children: ReactNode;
}) {
  return (
    <p
      className={cn(
        "m-0 flex gap-2 text-meta",
        tone === "error"
          ? "text-destructive-foreground"
          : "text-warning-foreground",
      )}
    >
      <AlertTriangle aria-hidden className="mt-0.5 size-3.5 shrink-0" />
      <span className="min-w-0">{children}</span>
    </p>
  );
}

const UNUSABLE: Partial<Record<Drive["status"], string>> = {
  missing:
    "Not there. Plug it in. If it already is, restart the Staaash worker.",
  unsupported:
    "This drive's format can't share files between backups, so every backup would take the full space. Use ext4, XFS, Btrfs, ZFS or NTFS instead of exFAT or FAT32.",
  unreadable:
    "Staaash can't write to this folder. Give the user it runs as access.",
};

function DriveNotes({ drive }: { drive: Drive }) {
  const { now, timeZone, clock } = useTime();
  const unusable = UNUSABLE[drive.status];
  if (unusable) return <Note tone="error">{unusable}</Note>;
  return (
    <>
      {drive.lastError ? (
        <Note tone="error">
          {drive.lastFailedAt
            ? `Failed ${formatNearTime(drive.lastFailedAt, now, timeZone, clock)}. `
            : null}
          {drive.lastError}
        </Note>
      ) : null}
      {drive.tooSmall ? (
        <Note tone="error">
          Too small. The first backup needs {formatBytes(drive.neededBytes!)},
          and {formatBytes(drive.keepFreeBytes ?? 0)} has to stay free.
        </Note>
      ) : null}
      {drive.sameDisk ? (
        <Note tone="warning">
          On the same disk as your files. If that disk dies, this backup is lost
          too.
        </Note>
      ) : null}
    </>
  );
}

const lastBackup = (
  { backups: [newest], neededBytes }: Drive,
  when: (value: string) => string,
) => {
  if (newest) return `Last backup ${when(newest.finishedAt)}`;
  // "0" is from a look at the drive before there were any files.
  return Number(neededBytes) > 0
    ? `No backup yet. The first one copies ${formatBytes(neededBytes!)}.`
    : "No backup yet";
};

const spaceParts = ({ usedBytes, freeBytes, totalBytes }: Drive) => {
  if (!freeBytes || !totalBytes) return null;
  const free = BigInt(freeBytes);
  const whole = BigInt(totalBytes);
  const backups = BigInt(usedBytes ?? 0);
  const other = whole - free - backups;
  return {
    whole,
    parts: [
      {
        key: "backups",
        label: "Backups",
        bytes: backups,
        color: "var(--primary)",
      },
      {
        key: "other",
        label: "Other things on the drive",
        bytes: other > 0n ? other : 0n,
        color: OTHER,
      },
      { key: "free", label: "Free", bytes: free, color: FREE },
    ],
  };
};

function DriveSwitch({ drive, isOwner }: { drive: Drive; isOwner: boolean }) {
  const act = useBackupAction();
  const cannotStart = drive.status !== "ready" || drive.tooSmall;
  const toggle = async (enabled: boolean) => {
    if (enabled && drive.sameDisk) {
      const ok = await confirmAction({
        title: "Back up to the same disk?",
        description: `${drive.name} is on the disk that holds your files. The backup takes ${Number(drive.neededBytes) > 0 ? formatBytes(drive.neededBytes!) : "as much space again"} there and is lost too if that disk dies.`,
        confirmLabel: "Turn on",
      });
      if (!ok) return;
    }
    await act(() =>
      read(
        api.api.admin.backups.drive.$put({
          json: { name: drive.name, enabled },
        }),
      ),
    );
  };
  return (
    <Switch
      aria-label={`Back up to ${drive.name}`}
      checked={drive.enabled}
      disabled={!isOwner || (!drive.enabled && cannotStart)}
      onCheckedChange={(enabled) => void toggle(enabled)}
    />
  );
}

/** One line per drive: what it is, how full, on or off. */
export function DriveLine({
  drive,
  isOwner,
}: {
  drive: Drive;
  isOwner: boolean;
}) {
  const { now, timeZone, clock } = useTime();
  const space = spaceParts(drive);
  return (
    <li className="grid gap-2.5 border-t border-border px-4 py-3 first:border-t-0">
      <div className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-5 gap-y-2.5 sm:grid-cols-[minmax(0,1fr)_minmax(0,14rem)_auto]">
        <div className="grid min-w-0 gap-0.5">
          <h3 className="m-0 truncate font-sans text-body font-semibold">
            {drive.name}
          </h3>
          <span className="text-label text-muted-foreground">
            {lastBackup(drive, (value) =>
              formatNearTime(value, now, timeZone, clock),
            )}
          </span>
        </div>
        {space ? (
          <div className="col-span-2 row-start-2 grid gap-1.5 sm:col-span-1 sm:row-start-auto">
            <Bar parts={space.parts} whole={space.whole} />
            <span className="text-label text-muted-foreground tabular-nums sm:text-end">
              {formatBytes(drive.freeBytes!)} of{" "}
              {formatBytes(drive.totalBytes!)} free
            </span>
          </div>
        ) : null}
        <DriveSwitch drive={drive} isOwner={isOwner} />
      </div>
      <DriveNotes drive={drive} />
    </li>
  );
}
