import type { ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";

import { ShortDate } from "@/components/time-provider";
import { appPath } from "@/lib/app-path";
import { entryQuery } from "@/src/queries";
import { TransferCard } from "@/src/workspace/transfer-card";
import { DriveGlyph } from "@staaash/ui/drive-glyph";
import { cn } from "@staaash/ui/utils";

export const useInstanceName = () =>
  useQuery(entryQuery).data?.instanceName ?? "Staaash";

/** The drive's name, on top of every page behind a link. */
function Brand() {
  const name = useInstanceName();
  return (
    <span className="flex min-w-0 items-center gap-2.5 font-heading text-lg font-medium">
      <DriveGlyph className="w-7" />
      <span className="truncate">{name}</span>
    </span>
  );
}

/** A page with one thing in its middle: a message, or a place to send files. */
export function ShareShell({ children }: { children: ReactNode }) {
  return (
    <div className="flex min-h-dvh flex-col bg-background">
      <header className="px-5 py-4 sm:px-6">
        <Brand />
      </header>
      <main className="mx-auto grid w-full max-w-xl flex-1 content-center gap-6 px-4 pb-16">
        {children}
      </main>
      <footer className="pb-6 text-center text-label text-muted-foreground">
        Shared with{" "}
        <a className="text-foreground hover:underline" href={appPath("/")}>
          Staaash
        </a>
      </footer>
    </div>
  );
}

/**
 * A shared folder or file, laid out like the drive's own pages: a bar, then
 * the title with what a visitor can do. A folder sits on a panel; one file
 * stands on the page itself and fills the window.
 */
export function PanelShell({
  above,
  title,
  meta,
  note,
  actions,
  expiresAt,
  transfers = <TransferCard />,
  variant = "folder",
  children,
}: {
  above?: ReactNode;
  title: string;
  meta: string;
  note?: ReactNode;
  actions: ReactNode;
  expiresAt: Date | string;
  /** What is being sent; without it, only what the desktop app saves. */
  transfers?: ReactNode;
  variant?: "folder" | "file";
  children: ReactNode;
}) {
  const file = variant === "file";
  return (
    <div
      className={cn(
        "flex flex-col bg-background",
        // As wide as a 16:9 video that fills the height left for it, so the
        // name, the file and Download share their edges.
        file
          ? "mx-auto h-dvh min-h-144 w-full sm:max-w-[max(44rem,calc((100dvh-10.25rem)*16/9+3rem))]"
          : "min-h-dvh",
      )}
    >
      <header
        className={cn(
          "sticky top-0 z-30 flex min-h-16 shrink-0 items-center gap-3 bg-background sm:px-6",
          file ? "px-4" : "px-5",
        )}
      >
        <Brand />
        <span className="ms-auto shrink-0 text-label text-muted-foreground">
          Open until <ShortDate value={expiresAt} />
        </span>
      </header>
      <main
        className={cn(
          "flex min-h-0 flex-1 flex-col gap-4 px-4 sm:px-6",
          file
            ? "pt-1 pb-4 sm:pb-6"
            : "rounded-t-3xl border border-b-0 border-border bg-card pt-5 pb-10 sm:mx-3 [body:has([data-slot=transfer-card])_&]:pb-44 sm:[body:has([data-slot=transfer-card])_&]:pb-28",
        )}
      >
        <div className="flex flex-wrap items-end justify-between gap-x-4 gap-y-3">
          <div className="grid min-w-0 gap-1">
            {above}
            <h1 className="m-0 font-heading text-2xl font-semibold break-words">
              {title}
            </h1>
            <p className="m-0 text-meta text-muted-foreground">{meta}</p>
            {note}
          </div>
          <div className="flex items-center gap-2 max-sm:w-full">{actions}</div>
        </div>
        {children}
      </main>
      {transfers}
    </div>
  );
}
