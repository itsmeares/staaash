import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Check } from "lucide-react";
import { useRef } from "react";

import { ConfirmHost, confirmAction } from "@/components/confirm-dialog";
import { api, read } from "@/lib/api";
import { formatBytes } from "@/lib/format-bytes";
import { entryQuery } from "@/src/queries";
import { Progress } from "@staaash/ui/components/progress";
import { Spinner } from "@staaash/ui/components/spinner";
import { cn } from "@staaash/ui/utils";

import { FirstRunFrame } from "./first-run-frame";
import styles from "./first-run.module.css";

type Entry = Awaited<ReturnType<NonNullable<typeof entryQuery.queryFn>>>;
type Restore = Extract<Entry, { state: "restoring" }>["restore"];

/** Runs one request, then shows what the server says next. */
export const useRestoreAction = () => {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (request: () => Promise<unknown>) => request(),
    onSettled: () => queryClient.invalidateQueries(entryQuery),
  });
};

export const fileCount = (count: number) =>
  `${count.toLocaleString("en")} ${count === 1 ? "file" : "files"}`;

const MINUTE_MS = 60_000;

const inWords = (minutes: number) => {
  if (minutes < 2) return "About a minute left";
  if (minutes < 90) return `About ${minutes} minutes left`;
  return `About ${Math.round(minutes / 60)} hours left`;
};

/** "About 40 minutes left", from how fast it went since the page opened. */
function TimeLeft({ copied, total }: { copied: number; total: number }) {
  const first = useRef({ at: Date.now(), copied });
  const spent = Date.now() - first.current.at;
  const done = copied - first.current.copied;
  // Too early to say anything that holds.
  if (spent < 5_000 || done <= 0) return null;
  const left = ((total - copied) / done) * spent;
  return (
    <span className="text-meta text-muted-foreground">
      {inWords(Math.ceil(left / MINUTE_MS))}
    </span>
  );
}

const describe = ({ copiedBytes, totalBytes }: Restore) => {
  if (!totalBytes) return "Opening the backup…";
  return `${formatBytes(copiedBytes)} of ${formatBytes(totalBytes)}`;
};

const askToStop = () =>
  confirmAction({
    title: "Stop the restore?",
    description:
      "What was copied so far is deleted here. The backup stays as it is.",
    confirmLabel: "Stop",
    destructive: true,
  });

const STEPS: { at: Restore["step"]; label: string }[] = [
  { at: "copying", label: "Your files" },
  { at: "database", label: "Accounts, shares and settings" },
  { at: "finishing", label: "Putting everything in place" },
];

function CopyProgress({ restore }: { restore: Restore }) {
  const { totalBytes, copiedBytes, isStopping } = restore;
  return (
    <div className="col-span-2 col-start-2 mt-3 grid gap-2">
      <Progress
        aria-label="Restore"
        value={
          totalBytes && !isStopping
            ? Math.floor((copiedBytes / totalBytes) * 100)
            : null
        }
      />
      {totalBytes && !isStopping ? (
        <TimeLeft copied={copiedBytes} total={totalBytes} />
      ) : null}
    </div>
  );
}

function RestoreStatus({ restore }: { restore: Restore }) {
  const now = STEPS.findIndex(({ at }) => at === restore.step);
  return (
    <>
      <ol className={cn(styles.panel, "m-0 list-none p-0")}>
        {STEPS.map(({ at, label }, index) => (
          <li
            aria-current={index === now ? "step" : undefined}
            className="grid grid-cols-[1.5rem_minmax(0,1fr)_auto] items-center gap-x-3.5 border-t border-white/8 px-5 py-4 first:border-t-0"
            key={at}
          >
            {index < now ? (
              <span className="grid size-6 place-items-center rounded-full bg-primary text-primary-foreground">
                <Check aria-label="Done" className="size-3.5" strokeWidth={3} />
              </span>
            ) : index === now ? (
              <Spinner aria-hidden className="size-5 text-primary" />
            ) : (
              <span className="ms-1 size-4 rounded-full border-2 border-white/25" />
            )}
            <span
              className={cn(
                "text-base font-medium",
                index > now && "text-muted-foreground",
              )}
            >
              {label}
            </span>
            {index === now && at === "copying" ? (
              <>
                <span className="text-meta tabular-nums">
                  {describe(restore)}
                </span>
                <CopyProgress restore={restore} />
              </>
            ) : null}
          </li>
        ))}
      </ol>
      <p className={styles.hint}>
        {restore.isStopping
          ? "Stopping…"
          : "You can close this page. The restore goes on."}
      </p>
    </>
  );
}

function RestoreActions({
  restore,
  action,
}: {
  restore: Restore;
  action: ReturnType<typeof useRestoreAction>;
}) {
  return (
    <div className={styles.nav}>
      {restore.canStop && !restore.isStopping ? (
        <button
          className={styles.back}
          disabled={action.isPending}
          type="button"
          onClick={async () => {
            if (await askToStop())
              action.mutate(() => read(api.api.restore.stop.$post()));
          }}
        >
          Stop
        </button>
      ) : null}
      {restore.error ? (
        <button
          className={styles.go}
          disabled={action.isPending}
          type="button"
          onClick={() =>
            action.mutate(() => read(api.api.restore.retry.$post()))
          }
        >
          Try again
        </button>
      ) : null}
    </div>
  );
}

/** What a Staaash shows while a backup is put back. */
export function RestoreScreen({ restore }: { restore: Restore }) {
  const { error, brokenFiles } = restore;
  const action = useRestoreAction();
  return (
    <FirstRunFrame name="Staaash" step="restore">
      <section aria-labelledby="restore-heading" className={styles.step}>
        <div className="grid w-full max-w-md justify-items-center gap-6">
          <h1
            className={cn(styles.display, styles.readable)}
            id="restore-heading"
          >
            {error ? "The restore stopped." : "Bringing your drive back."}
          </h1>
          {error ? (
            <p className={styles.hint} role="alert">
              {error}
            </p>
          ) : (
            <RestoreStatus restore={restore} />
          )}
          {brokenFiles ? (
            <p className={styles.hint}>
              {fileCount(brokenFiles)} in this backup{" "}
              {brokenFiles === 1 ? "is" : "are"} missing or damaged. Everything
              else comes back. Admin lists them when the drive opens.
            </p>
          ) : null}
        </div>
        {action.error ? (
          <p className={styles.error} role="alert">
            {action.error.message}
          </p>
        ) : null}
      </section>
      <RestoreActions action={action} restore={restore} />
      <ConfirmHost />
    </FirstRunFrame>
  );
}
