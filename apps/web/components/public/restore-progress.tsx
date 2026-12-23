import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useRef } from "react";

import { ConfirmHost, confirmAction } from "@/components/confirm-dialog";
import { api, read } from "@/lib/api";
import { formatBytes } from "@/lib/format-bytes";
import { entryQuery } from "@/src/queries";
import { Progress } from "@staaash/ui/components/progress";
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
  return <span>{inWords(Math.ceil(left / MINUTE_MS))}</span>;
}

const describe = ({ step, copiedBytes, totalBytes, isStopping }: Restore) => {
  if (isStopping) return "Stopping…";
  if (step === "database") return "Putting the database back…";
  if (step === "finishing") return "Almost done…";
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

function RestoreStatus({ restore }: { restore: Restore }) {
  const { totalBytes, copiedBytes, step } = restore;
  const isCopying = step === "copying" && !restore.isStopping;
  return (
    <>
      <Progress
        aria-label="Restore"
        value={
          isCopying && totalBytes
            ? Math.floor((copiedBytes / totalBytes) * 100)
            : null
        }
      />
      <div className={cn(styles.hint, "grid gap-1 tabular-nums")}>
        <span>{describe(restore)}</span>
        {isCopying && totalBytes ? (
          <TimeLeft copied={copiedBytes} total={totalBytes} />
        ) : null}
      </div>
      <p className={styles.hint}>
        You can close this page. The restore goes on.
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
