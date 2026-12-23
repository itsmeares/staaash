import { useEffect, useState } from "react";

import { AddBackupDrive } from "@/components/add-backup-drive";
import { api, read } from "@/lib/api";
import { formatBytes } from "@/lib/format-bytes";
import { calendarDaysUntil, formatClock, formatDate } from "@/lib/time";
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

const zone = getBrowserTimeZone();
const keyOf = ({ drive, name }: Backup) => `${drive}/${name}`;

const dayOf = ({ finishedAt }: Backup) => {
  const days = calendarDaysUntil(finishedAt, new Date(), zone);
  if (days === 0) return "Today";
  if (days === -1) return "Yesterday";
  return formatDate(finishedAt, zone);
};

function BackupRow({
  backup,
  showDrive,
  isPicked,
  onPick,
  onDone,
}: {
  backup: Backup;
  showDrive: boolean;
  isPicked: boolean;
  onPick: () => void;
  onDone: () => void;
}) {
  return (
    <label
      className={styles.backup}
      data-off={backup.isTooNew || undefined}
      onClick={(event) => {
        // The arrow keys click too, but only look around in the list.
        if (!event.detail || backup.isTooNew) return;
        event.preventDefault();
        onPick();
        onDone();
      }}
    >
      <input
        autoFocus={isPicked}
        checked={isPicked}
        className="sr-only"
        disabled={backup.isTooNew}
        name="backup"
        type="radio"
        onChange={onPick}
      />
      <span className="flex min-w-0 flex-1 flex-wrap items-baseline justify-between gap-x-4 gap-y-0.5">
        <span className="text-base font-medium tabular-nums">
          {dayOf(backup)}, {formatClock(backup.finishedAt, zone)}
        </span>
        <span className={styles.backupNote}>
          {showDrive ? `${backup.drive}, ` : null}
          {backup.isTooNew
            ? `made by Staaash ${backup.appVersion}. Update this one first.`
            : formatBytes(backup.sizeBytes)}
        </span>
      </span>
    </label>
  );
}

/** Nearly everyone wants the newest backup, so it is already the answer. */
function PickedBackup({
  backup,
  onChange,
}: {
  backup: Backup;
  /** Left out where there is nothing else to pick. */
  onChange?: () => void;
}) {
  const day = dayOf(backup).replace(/^[TY]/, (letter) => letter.toLowerCase());
  return (
    <div className="grid justify-items-center gap-5">
      <h1 className={cn(styles.display, styles.readable)} id="restore-heading">
        Go back to{" "}
        {onChange ? (
          <button
            aria-label={`${day}, pick another backup`}
            autoFocus
            className={styles.flip}
            type="button"
            onClick={onChange}
          >
            {day}
          </button>
        ) : (
          day
        )}
        ?
      </h1>
      <p className={cn(styles.hint, "tabular-nums")}>
        {formatClock(backup.finishedAt, zone)}, {fileCount(backup.fileCount)},{" "}
        {formatBytes(backup.sizeBytes)}, from {backup.drive}
      </p>
    </div>
  );
}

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
  const [isListOpen, setIsListOpen] = useState(false);
  const showsList = isListOpen || !backup;
  const goBack = () => (isListOpen ? setIsListOpen(false) : onBack());

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") goBack();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  return (
    <FirstRunFrame name="Staaash" step="restore">
      <section aria-labelledby="restore-heading" className={styles.step}>
        <div className="grid w-full max-w-xl justify-items-center gap-8">
          {showsList ? (
            <>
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
                      onDone={() => setIsListOpen(false)}
                      onPick={() => setPicked(keyOf(each))}
                    />
                  ))}
                </div>
              ) : (
                <NoBackups found={found} />
              )}
            </>
          ) : (
            <PickedBackup
              backup={backup}
              onChange={
                backups.length > 1 ? () => setIsListOpen(true) : undefined
              }
            />
          )}
        </div>
        {action.error ? (
          <p className={styles.error} role="alert">
            {action.error.message}
          </p>
        ) : null}
      </section>
      <div className={styles.nav}>
        <button className={styles.back} type="button" onClick={goBack}>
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
