import { useQueryClient } from "@tanstack/react-query";
import type { ErrorComponentProps } from "@tanstack/react-router";
import { AlertTriangle, Bug, Check, Copy, RotateCw } from "lucide-react";
import { useEffect, useState } from "react";

import { formatVersionLabel } from "@staaash/config/version";
import { Button } from "@staaash/ui/components/button";

import { copyText } from "@/lib/clipboard";
import { bugReportUrl } from "@/lib/help-links";
import { shellQuery } from "@/src/queries";

type Problem = { version: string; page: string; message: string };

const problemOf = (error: unknown, version = ""): Problem => ({
  version,
  page: window.location.pathname,
  message: error instanceof Error ? error.message : String(error),
});

const detailsOf = ({ version, page, message }: Problem) =>
  `Staaash ${formatVersionLabel(version)}\nPage: ${page}\nError: ${message}`;

function ReportButton({ version, page, message }: Problem) {
  return (
    <Button
      render={
        <a
          href={bugReportUrl(version, { message, page })}
          rel="noopener noreferrer"
          target="_blank"
        />
      }
      variant="outline"
    >
      <Bug aria-hidden />
      Report this problem
    </Button>
  );
}

function CopyButton({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <Button
      variant="outline"
      onClick={() =>
        void copyText(text).then(
          () => setCopied(true),
          () => undefined,
        )
      }
    >
      {copied ? <Check aria-hidden /> : <Copy aria-hidden />}
      {copied ? "Copied" : "Copy details"}
    </Button>
  );
}

/**
 * A page threw while drawing. Inside the drive the sidebar and top bar stay.
 * The owner can report it on GitHub; a member copies the details for the
 * person who runs the drive, since GitHub is the wrong place for them.
 */
export function CrashPage({ error }: ErrorComponentProps) {
  // Read, never fetch: a crash before sign-in has no shell to load.
  const info = useQueryClient().getQueryData(shellQuery.queryKey)?.info;
  const problem = problemOf(error, info?.appVersion);
  const [advice, action] = info?.isOwner
    ? [
        "Refresh to try again. If it happens again, report it with the details below so it can be fixed.",
        <ReportButton {...problem} />,
      ]
    : [
        "Refresh to try again. If it happens again, copy the details and send them to the person who runs this drive.",
        <CopyButton text={detailsOf(problem)} />,
      ];

  useEffect(() => {
    console.error("[app] page error:", error);
  }, [error]);

  return (
    <section
      aria-live="polite"
      className="grid min-h-[min(58vh,520px)] place-items-center p-4"
      role="alert"
    >
      <div className="grid w-full max-w-md justify-items-center gap-4 text-center">
        <AlertTriangle aria-hidden className="size-6 text-warning-foreground" />
        <div className="grid justify-items-center gap-1.5">
          <h1 className="m-0 font-heading text-headline font-semibold">
            This page stopped working
          </h1>
          <p className="m-0 text-body text-muted-foreground">{advice}</p>
        </div>
        <pre className="m-0 w-full overflow-x-auto rounded-lg border border-border bg-hover px-3.5 py-3 text-left font-mono text-meta whitespace-pre-wrap text-muted-foreground">
          {detailsOf(problem)}
        </pre>
        <div className="flex flex-wrap justify-center gap-2">
          {/* A full reload: resetting the boundary can show the same saved error again. */}
          <Button onClick={() => window.location.reload()}>
            <RotateCw aria-hidden />
            Refresh
          </Button>
          {action}
        </div>
      </div>
    </section>
  );
}
