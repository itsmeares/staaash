import { AlertTriangle, ChevronDown, HardDrive } from "lucide-react";
import type { ReactNode } from "react";

import { confirmAction } from "@/components/confirm-dialog";
import { SettingsCard } from "@/components/settings-layout";
import { DateTime, useTime } from "@/components/time-provider";
import { api, read } from "@/lib/api";
import { formatBytes } from "@/lib/format-bytes";
import { formatNearTime } from "@/lib/time";
import { Bar, FREE, OTHER } from "@/src/workspace/admin/space-panel";
import {
  Collapsible,
  CollapsiblePanel,
  CollapsibleTrigger,
} from "@staaash/ui/components/collapsible";
import { Switch } from "@staaash/ui/components/switch";
import { cn } from "@staaash/ui/utils";

import { useBackupAction, type BackupsData } from "./use-backup-action";

type Drive = BackupsData["drives"][number];
type Backup = Drive["backups"][number];

const count = (value: number, word: string) =>
  `${value.toLocaleString("en-GB")} ${word}${value === 1 ? "" : "s"}`;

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
  return neededBytes
    ? `No backup yet. The first one copies ${formatBytes(neededBytes)}.`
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

function BackupRow({ backup }: { backup: Backup }) {
  const { problems } = backup;
  return (
    <li className="grid gap-1.5 border-t border-border px-4 py-2.5">
      <div className="flex items-baseline justify-between gap-3">
        <span className="text-meta font-medium">
          <DateTime value={backup.finishedAt} />
        </span>
        <span
          className="text-meta text-muted-foreground tabular-nums"
          title="What this backup added to the drive"
        >
          +{formatBytes(backup.addedBytes)}
        </span>
      </div>
      <span className="text-label text-muted-foreground tabular-nums">
        {count(backup.fileCount, "file")}, {formatBytes(backup.sizeBytes)}
      </span>
      {problems.length ? (
        <details className="text-label text-warning-foreground">
          <summary className="cursor-pointer">
            {count(problems.length, "file")} had a problem
          </summary>
          <ul className="m-0 mt-1.5 grid list-none gap-1 p-0 wrap-anywhere text-muted-foreground">
            {problems.map((problem, index) => (
              // The list never changes, and Locked files all read the same.
              <li key={index}>{problem}</li>
            ))}
          </ul>
        </details>
      ) : null}
    </li>
  );
}

function BackupList({ backups }: { backups: Backup[] }) {
  return (
    <Collapsible className="border-t border-border">
      <CollapsibleTrigger className="group flex min-h-11 w-full cursor-pointer items-center justify-between px-4 text-meta font-medium outline-none hover:bg-hover focus-visible:bg-hover">
        {count(backups.length, "backup")}
        <ChevronDown
          aria-hidden
          className="size-4 text-muted-foreground transition-transform duration-200 group-data-panel-open:rotate-180 motion-reduce:transition-none"
        />
      </CollapsibleTrigger>
      <CollapsiblePanel>
        <p className="m-0 px-4 pt-2 pb-3 text-label text-muted-foreground">
          Each one is a full copy in a folder named after its date. To get a
          file back, open the folder on the drive and copy the file out.
        </p>
        <ul className="m-0 max-h-96 scrollbar-thin list-none overflow-y-auto p-0">
          {backups.map((backup) => (
            <BackupRow backup={backup} key={backup.name} />
          ))}
        </ul>
      </CollapsiblePanel>
    </Collapsible>
  );
}

function DriveSpace({ drive }: { drive: Drive }) {
  const space = spaceParts(drive);
  if (!space) return null;
  return (
    <div className="grid gap-2">
      <Bar parts={space.parts} whole={space.whole} />
      <div className="flex justify-between gap-3 text-meta text-muted-foreground tabular-nums">
        <span>
          {drive.backups.length
            ? `Backups use ${formatBytes(drive.usedBytes ?? 0)}`
            : null}
        </span>
        <span>
          {formatBytes(drive.freeBytes!)} of {formatBytes(drive.totalBytes!)}{" "}
          free
        </span>
      </div>
    </div>
  );
}

function DriveSwitch({ drive, isOwner }: { drive: Drive; isOwner: boolean }) {
  const act = useBackupAction();
  const cannotStart = drive.status !== "ready" || drive.tooSmall;
  const toggle = async (enabled: boolean) => {
    if (enabled && drive.sameDisk) {
      const ok = await confirmAction({
        title: "Back up to the same disk?",
        description: `${drive.name} is on the disk that holds your files. The backup takes ${drive.neededBytes ? formatBytes(drive.neededBytes) : "as much space again"} there and is lost too if that disk dies.`,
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

export function DriveCard({
  drive,
  isOwner,
}: {
  drive: Drive;
  isOwner: boolean;
}) {
  const { now, timeZone, clock } = useTime();
  return (
    <SettingsCard>
      <div className="grid gap-3.5 px-4 py-4">
        <div className="flex items-center gap-3.5">
          <span
            className={cn(
              "flex size-9 shrink-0 items-center justify-center rounded-full",
              drive.enabled
                ? "bg-primary/14 text-primary-ink"
                : "bg-hover text-muted-foreground",
            )}
          >
            <HardDrive aria-hidden className="size-4" />
          </span>
          <div className="grid min-w-0 flex-1 gap-0.5">
            <h3 className="m-0 truncate font-sans text-body font-semibold">
              {drive.name}
            </h3>
            <span className="text-meta text-muted-foreground">
              {lastBackup(drive, (value) =>
                formatNearTime(value, now, timeZone, clock),
              )}
            </span>
          </div>
          <DriveSwitch drive={drive} isOwner={isOwner} />
        </div>
        <DriveSpace drive={drive} />
        <DriveNotes drive={drive} />
      </div>
      {drive.backups.length ? <BackupList backups={drive.backups} /> : null}
    </SettingsCard>
  );
}
