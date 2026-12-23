import { useSuspenseQuery } from "@tanstack/react-query";
import { HardDriveDownload } from "lucide-react";
import { useEffect, useState } from "react";

import { CopyBlock } from "@/components/copy-block";
import { PageHeader } from "@/components/page-header";
import { SettingsCard } from "@/components/settings-layout";
import { useTime } from "@/components/time-provider";
import { api, read } from "@/lib/api";
import { formatBytes } from "@/lib/format-bytes";
import { helpLinks } from "@/lib/help-links";
import { formatNearTime } from "@/lib/time";
import { adminBackupsQuery } from "@/src/queries";
import { AdminGroup, AdminPage } from "@/src/workspace/admin/admin-panel";
import { Button } from "@staaash/ui/components/button";
import { Progress } from "@staaash/ui/components/progress";
import { Spinner } from "@staaash/ui/components/spinner";
import { toast } from "@staaash/ui/components/toast";

import { DriveCard } from "./drive-card";
import { ScheduleForm } from "./schedule-form";
import { useBackupAction, type BackupsData } from "./use-backup-action";

const progressOf = ({
  isRunning,
  progress: { drive, copiedBytes = 0, totalBytes },
}: NonNullable<BackupsData["run"]>) => {
  if (!isRunning || !drive)
    return { title: "Starting a backup", detail: "", percent: null };
  const title = `Backing up to ${drive}`;
  if (totalBytes === undefined)
    return { title, detail: "Looking for changes…", percent: null };
  if (copiedBytes >= totalBytes)
    return { title, detail: "Finishing up…", percent: null };
  return {
    title,
    detail: `${formatBytes(copiedBytes)} of ${formatBytes(totalBytes)}`,
    percent: (copiedBytes / totalBytes) * 100,
  };
};

function RunCard({
  run,
  isOwner,
}: {
  run: NonNullable<BackupsData["run"]>;
  isOwner: boolean;
}) {
  const act = useBackupAction();
  const [isStopping, setIsStopping] = useState(false);
  const { title, detail, percent } = progressOf(run);
  const stop = async () => {
    setIsStopping(true);
    const stopped = await act(() =>
      read(
        api.api.admin.jobs[":jobId"].cancel.$post({ param: { jobId: run.id } }),
      ),
    );
    if (stopped)
      toast.success("Stopping the backup", {
        description:
          "The next one goes on from here. Wait a few seconds before you unplug the drive.",
      });
    setIsStopping(false);
  };
  return (
    <SettingsCard>
      <div className="grid gap-3 px-4 py-3.5">
        <div className="flex items-center gap-3">
          <Spinner aria-hidden className="size-4 text-primary" />
          <span className="min-w-0 flex-1 truncate text-body font-semibold">
            {title}
          </span>
          <span className="text-meta text-muted-foreground tabular-nums">
            {detail}
          </span>
          {isOwner ? (
            <Button
              disabled={isStopping}
              size="sm"
              variant="outline"
              onClick={() => void stop()}
            >
              Stop
            </Button>
          ) : null}
        </div>
        <Progress aria-label={title} value={percent} />
      </div>
    </SettingsCard>
  );
}

const GUIDE = `${helpLinks.guides}backup-and-restore/`;
const DOCKER_LINES = `services:
  worker:
    volumes:
      - /mnt/backup-drive:/backups/backup-drive`;
const WINDOWS_LINES = "BACKUP_FOLDERS='E:\\Staaash backups'";

function AddDrive({ isWindows }: { isWindows: boolean }) {
  return (
    <div className="grid gap-4 px-5 py-5">
      <div className="flex items-start gap-3.5">
        <span className="flex size-9 shrink-0 items-center justify-center rounded-full bg-primary/14 text-primary-ink">
          <HardDriveDownload aria-hidden className="size-4" />
        </span>
        <div className="grid gap-1">
          <h2 className="m-0 text-body font-semibold">Add a backup drive</h2>
          <p className="m-0 text-meta text-muted-foreground">
            {isWindows ? (
              <>
                Add this line to <code className="text-label">staaash.env</code>{" "}
                with your own folder, then restart the Staaash worker. Separate
                more folders with a semicolon.
              </>
            ) : (
              <>
                Add the last line to{" "}
                <code className="text-label">docker-compose.yml</code> with your
                own folder before the colon, then run{" "}
                <code className="text-label">docker compose up -d</code>. Use
                one line per drive.
              </>
            )}
          </p>
        </div>
      </div>
      <CopyBlock
        label="settings"
        text={isWindows ? WINDOWS_LINES : DOCKER_LINES}
      />
      <Button
        className="justify-self-start"
        render={<a href={GUIDE} rel="noopener noreferrer" target="_blank" />}
        size="sm"
        variant="outline"
      >
        Read the guide
      </Button>
    </div>
  );
}

/** One line under the title: when the next backup is, or how to get one. */
function useSummary({ drives, nextRunAt, run }: BackupsData) {
  const { now, timeZone, clock } = useTime();
  if (!drives.length) return undefined;
  if (!drives.some(({ enabled }) => enabled))
    return "Off. Turn on a drive to start.";
  if (run) return undefined;
  return nextRunAt
    ? `Next backup ${formatNearTime(nextRunAt, now, timeZone, clock)}`
    : "Planning the next backup…";
}

export function BackupsPage() {
  const data = useSuspenseQuery(adminBackupsQuery).data;
  const { drives, run, isOwner, isChecking } = data;
  const act = useBackupAction();
  const summary = useSummary(data);

  // The worker only looks at the drives when someone wants to know.
  useEffect(() => {
    if (isOwner) void act(() => read(api.api.admin.backups.check.$post()));
  }, [act, isOwner]);

  const canRun = isOwner && !run && drives.some(({ enabled }) => enabled);
  return (
    <AdminPage>
      <PageHeader
        actions={
          canRun ? (
            <Button
              onClick={() =>
                void act(() => read(api.api.admin.backups.run.$post()))
              }
            >
              Back up now
            </Button>
          ) : null
        }
        description={summary}
        title="Backups"
      />
      {run ? <RunCard isOwner={isOwner} run={run} /> : null}
      {drives.length ? (
        <>
          <AdminGroup title="Drives">
            <div className="grid items-start gap-3 lg:grid-cols-2">
              {drives.map((drive) => (
                <DriveCard drive={drive} isOwner={isOwner} key={drive.name} />
              ))}
            </div>
            <a
              className="justify-self-start text-meta text-muted-foreground hover:text-foreground"
              href={GUIDE}
              rel="noopener noreferrer"
              target="_blank"
            >
              Add another drive
            </a>
          </AdminGroup>
          <ScheduleForm isOwner={isOwner} settings={data.settings} />
        </>
      ) : (
        <SettingsCard>
          {isChecking ? (
            <div className="flex min-h-14 items-center gap-3 px-4 text-body text-muted-foreground">
              <Spinner aria-hidden className="size-4" />
              Looking for backup drives…
            </div>
          ) : (
            <AddDrive isWindows={data.isWindows} />
          )}
        </SettingsCard>
      )}
    </AdminPage>
  );
}
