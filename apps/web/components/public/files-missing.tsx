import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useRouter } from "@tanstack/react-router";
import { useEffect, useRef, type ReactNode } from "react";

import { FILES_MISSING_EVENT } from "@/lib/api";
import { helpLinks } from "@/lib/help-links";
import { entryQuery } from "@/src/queries";
import { cn } from "@staaash/ui/utils";

import { FirstRunFrame } from "./first-run-frame";
import styles from "./first-run.module.css";

const POLL_MS = 5_000;

/** What a Staaash shows while the disk with its files is not there. */
function FilesMissingScreen({ name }: { name: string }) {
  return (
    <FirstRunFrame name={name} step="files-missing">
      <section aria-labelledby="files-missing-heading" className={styles.step}>
        <div className="grid w-full max-w-xl justify-items-center gap-6">
          <h1
            className={cn(styles.display, styles.readable, "text-balance")}
            id="files-missing-heading"
          >
            Staaash can&apos;t find its files.
          </h1>
          <p className={cn(styles.hint, "max-w-md text-balance")}>
            The disk they are on may not be connected. Connect it, then restart
            Staaash.
          </p>
        </div>
      </section>
      <div className={styles.nav}>
        <a
          className={cn(styles.go, "no-underline")}
          href={helpLinks.filesMissing}
          rel="noreferrer"
          target="_blank"
        >
          Open the guide
        </a>
      </div>
    </FirstRunFrame>
  );
}

/** Swaps any open page for the screen above, and back once the files are. */
export function FilesMissingGate({ children }: { children: ReactNode }) {
  const router = useRouter();
  const queryClient = useQueryClient();
  const { data } = useQuery({
    ...entryQuery,
    // Only reads what others fetched, until there is something to wait for.
    enabled: ({ state }) => state.data?.state === "files-missing",
    refetchInterval: POLL_MS,
  });
  const isMissing = data?.state === "files-missing";
  useEffect(() => {
    const ask = () =>
      void queryClient.fetchQuery({ ...entryQuery, staleTime: 0 }).catch(
        // The page that got the answer shows its own error.
        () => undefined,
      );
    window.addEventListener(FILES_MISSING_EVENT, ask);
    return () => window.removeEventListener(FILES_MISSING_EVENT, ask);
  }, [queryClient]);
  const wasMissing = useRef(false);
  useEffect(() => {
    if (wasMissing.current && !isMissing) {
      void queryClient.invalidateQueries();
      void router.invalidate();
    }
    wasMissing.current = isMissing;
  }, [isMissing, queryClient, router]);
  return isMissing ? <FilesMissingScreen name={data.instanceName} /> : children;
}
