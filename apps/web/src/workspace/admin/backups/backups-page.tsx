import { useSuspenseQuery } from "@tanstack/react-query";
import { AlertTriangle, Check, HardDriveDownload, Power } from "lucide-react";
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
import { cn } from "@staaash/ui/utils";

import { BackupDays, count } from "./backup-days";
import { type Drive, DriveLine } from "./drive-line";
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
        // The worker may still be writing, and only the system knows when not.
        description:
          "The next one goes on from here. Eject the drive before you unplug it.",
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

const inUse = (drives: Drive[]) => drives.filter(({ enabled }) => enabled);

const inWords = (names: string[]) => new Intl.ListFormat("en-GB").format(names);

const TONES = {
  good: { icon: Check, look: "bg-success/16 text-success-foreground" },
  warning: {
    icon: AlertTriangle,
    look: "bg-warning/16 text-warning-foreground",
  },
  error: {
    icon: AlertTriangle,
    look: "bg-destructive/16 text-destructive-foreground",
  },
  off: { icon: Power, look: "bg-hover text-muted-foreground" },
};

/** How it stands right now: one short sentence, and one line under it. */
function useStanding({ drives, nextRunAt }: BackupsData): {
  tone: keyof typeof TONES;
  title: string;
  detail: string;
} {
  const { now, timeZone, clock } = useTime();
  // "03:12 yesterday" reads better the other way around in a sentence.
  const near = (value: string) =>
    formatNearTime(value, now, timeZone, clock).replace(
      /^(.+) (today|yesterday|tonight|tomorrow)$/,
      "$2 at $1",
    );
  const active = inUse(drives);
  if (!active.length)
    return {
      tone: "off",
      title: "Backups are off",
      detail: "Turn on a drive to start.",
    };
  const next = nextRunAt ? `Next one ${near(nextRunAt)}.` : "";
  const newestOf = (some: Drive[]) =>
    some
      .flatMap(({ backups }) => backups[0]?.finishedAt ?? [])
      .sort()
      .at(-1);
  const broken = active.filter(
    ({ status, lastError, tooSmall }) =>
      status !== "ready" || lastError || tooSmall,
  );
  const lastGood = newestOf(broken);
  if (broken.length)
    return {
      tone: "error",
      title:
        broken.length < active.length
          ? `No new backups on ${inWords(broken.map(({ name }) => name))}`
          : "Backups stopped",
      detail: lastGood ? `Last good one ${near(lastGood)}. ${next}` : next,
    };
  const newest = newestOf(active);
  if (!newest) return { tone: "off", title: "No backup yet", detail: next };
  const title = `Backed up ${near(newest)}`;
  const problems = Math.max(
    ...active.map(({ backups }) => backups[0]?.problems.length ?? 0),
  );
  if (problems)
    return {
      tone: "warning",
      title,
      detail: `${count(problems, "file")} had a problem. ${next}`,
    };
  return { tone: "good", title, detail: next };
}

function Standing({ data }: { data: BackupsData }) {
  const { drives, run, isOwner } = data;
  const act = useBackupAction();
  const { tone, title, detail } = useStanding(data);
  const { icon: Icon, look } = TONES[tone];
  return (
    <header className="flex flex-wrap items-center gap-4 pt-1">
      <span
        className={cn(
          "grid size-12 shrink-0 place-items-center rounded-full",
          look,
        )}
      >
        <Icon aria-hidden className="size-5" strokeWidth={2.5} />
      </span>
      <div className="grid min-w-0 flex-1 basis-64 gap-1">
        <p className="m-0 font-heading text-[1.75rem] leading-tight font-medium tracking-tight">
          {title}
        </p>
        <p className="m-0 text-body text-muted-foreground">{detail}</p>
      </div>
      {isOwner && !run && inUse(drives).length ? (
        <Button
          onClick={() =>
            void act(() => read(api.api.admin.backups.run.$post()))
          }
        >
          Back up now
        </Button>
      ) : null}
    </header>
  );
}

function NoDrives({ data }: { data: BackupsData }) {
  return (
    <AdminPage>
      <PageHeader title="Backups" />
      <SettingsCard>
        {data.isChecking ? (
          <div className="flex min-h-14 items-center gap-3 px-4 text-body text-muted-foreground">
            <Spinner aria-hidden className="size-4" />
            Looking for backup drives…
          </div>
        ) : (
          <AddDrive isWindows={data.isWindows} />
        )}
      </SettingsCard>
    </AdminPage>
  );
}

export function BackupsPage() {
  const data = useSuspenseQuery(adminBackupsQuery).data;
  const { drives, run, isOwner } = data;
  const act = useBackupAction();

  // The worker only looks at the drives when someone wants to know.
  useEffect(() => {
    if (isOwner) void act(() => read(api.api.admin.backups.check.$post()));
  }, [act, isOwner]);

  if (!drives.length) return <NoDrives data={data} />;
  const filled = drives.filter(({ backups }) => backups.length);
  return (
    <AdminPage>
      <h1 className="sr-only">Backups</h1>
      <Standing data={data} />
      {run ? <RunCard isOwner={isOwner} run={run} /> : null}
      {filled.map((drive) => (
        <AdminGroup
          key={drive.name}
          title={
            filled.length > 1
              ? `Days you can go back to on ${drive.name}`
              : "Days you can go back to"
          }
        >
          <BackupDays drive={drive} />
        </AdminGroup>
      ))}
      <AdminGroup title="Drives">
        <SettingsCard>
          <ul className="m-0 list-none p-0">
            {drives.map((drive) => (
              <DriveLine drive={drive} isOwner={isOwner} key={drive.name} />
            ))}
          </ul>
        </SettingsCard>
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
    </AdminPage>
  );
}
