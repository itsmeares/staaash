import { useEffect, useState } from "react";

import { AddBackupDrive } from "@/components/add-backup-drive";
import { api, read } from "@/lib/api";
import { formatBytes } from "@/lib/format-bytes";
import { formatDateTime } from "@/lib/time";
import type { entryQuery } from "@/src/queries";
import { getBrowserTimeZone } from "@staaash/config/time-zone";
import { Spinner } from "@staaash/ui/components/spinner";
import { cn } from "@staaash/ui/utils";

import { FirstRunFrame } from "./first-run-frame";
import styles from "./first-run.module.css";
import { fileCount, useRestoreAction } from "./restore-progress";

type Entry = Awaited<ReturnType<NonNullable<typeof entryQuery.queryFn>>>;
type Found = Extract<Entry, { state: "setup" }>["found"];
type Backup = Found["backups"][number];

function BackupRow({
  backup,
  showDrive,
  isPicked,
  onPick,
}: {
  backup: Backup;
  showDrive: boolean;
  isPicked: boolean;
  onPick: () => void;
}) {
  return (
    <label className={styles.backup} data-off={backup.isTooNew || undefined}>
      <input
        checked={isPicked}
        className="sr-only"
        disabled={backup.isTooNew}
        name="backup"
        type="radio"
        onChange={onPick}
      />
      <span className="grid min-w-0 gap-0.5">
        <span className="text-lg font-medium tabular-nums">
          {formatDateTime(backup.finishedAt, getBrowserTimeZone())}
        </span>
        <span className={styles.backupNote}>
          {backup.isTooNew
            ? `Made by Staaash ${backup.appVersion}. Update this one first.`
            : `${fileCount(backup.fileCount)}, ${formatBytes(backup.sizeBytes)}`}
        </span>
      </span>
      {showDrive ? (
        <span className={cn(styles.backupNote, "truncate")}>
          {backup.drive}
        </span>
      ) : null}
    </label>
  );
}

const keyOf = ({ drive, name }: Backup) => `${drive}/${name}`;

function NoBackups({ found }: { found: Found }) {
  if (found.isLooking)
    return (
      <p className={cn(styles.hint, "flex items-center gap-3")}>
        <Spinner aria-hidden className="size-4" />
        Looking for backups…
      </p>
    );
  return (
    <div className={styles.panel}>
      {found.drives.length ? (
        <p className="m-0 px-5 py-5 text-body">
          There is no backup in {found.drives.join(" or ")}. Pick the folder
          that holds the backups, not one of the backups in it.
        </p>
      ) : (
        <AddBackupDrive
          isWindows={found.isWindows}
          title="Connect the drive with your backups"
        />
      )}
    </div>
  );
}

/** Picks a backup to fill a new Staaash with. */
export function RestorePicker({
  found,
  onBack,
}: {
  found: Found;
  onBack: () => void;
}) {
  const { backups } = found;
  const [picked, setPicked] = useState<string | null>(null);
  const action = useRestoreAction();
  const backup =
    backups.find((each) => keyOf(each) === picked) ??
    backups.find(({ isTooNew }) => !isTooNew);
  const drives = new Set(backups.map(({ drive }) => drive));

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onBack();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onBack]);

  return (
    <FirstRunFrame name="Staaash" step="restore">
      <section aria-labelledby="restore-heading" className={styles.step}>
        <div className="grid w-full max-w-xl justify-items-center gap-8">
          <h1
            className={cn(styles.display, styles.readable)}
            id="restore-heading"
          >
            Pick a backup.
          </h1>
          {backups.length ? (
            <div
              aria-label="Backup"
              className={cn(styles.panel, styles.backups)}
              role="radiogroup"
            >
              {backups.map((each) => (
                <BackupRow
                  backup={each}
                  isPicked={each === backup}
                  key={keyOf(each)}
                  showDrive={drives.size > 1}
                  onPick={() => setPicked(keyOf(each))}
                />
              ))}
            </div>
          ) : (
            <NoBackups found={found} />
          )}
        </div>
        {action.error ? (
          <p className={styles.error} role="alert">
            {action.error.message}
          </p>
        ) : null}
      </section>
      <div className={styles.nav}>
        <button className={styles.back} type="button" onClick={onBack}>
          Back
        </button>
        {backup ? (
          <button
            className={styles.go}
            disabled={action.isPending}
            type="button"
            onClick={() =>
              action.mutate(() =>
                read(
                  api.api.restore.$post({
                    json: { drive: backup.drive, backup: backup.name },
                  }),
                ),
              )
            }
          >
            Restore
          </button>
        ) : found.isLooking ? null : (
          <button
            className={styles.go}
            disabled={action.isPending}
            type="button"
            onClick={() =>
              action.mutate(() => read(api.api.restore.look.$post()))
            }
          >
            Look again
          </button>
        )}
      </div>
    </FirstRunFrame>
  );
}
