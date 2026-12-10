import { appPath } from "@/lib/app-path";
import type React from "react";
import { useQuery } from "@tanstack/react-query";

import { DriveGlyph } from "@staaash/ui/drive-glyph";
import { cn } from "@staaash/ui/utils";

import { entryQuery } from "@/src/queries";
import { Transfers } from "@/src/workspace/transfers";

export const useInstanceName = () =>
  useQuery(entryQuery).data?.instanceName ?? "Staaash";

/**
 * Every public page: the drive's name on top, the content, and a quiet
 * footer. Visitors see the drive, not an app chrome.
 */
export function ShareShell({
  children,
  width = "wide",
  label = "Shared with you",
}: {
  children: React.ReactNode;
  width?: "narrow" | "wide";
  /** A word on the right of the header; null leaves it out. */
  label?: string | null;
}) {
  const name = useInstanceName();
  return (
    <div className="flex min-h-dvh flex-col bg-background">
      <header className="mx-auto flex w-full max-w-6xl items-center gap-2.5 px-5 py-4">
        <DriveGlyph />
        <span className="min-w-0 truncate font-heading text-lg font-medium">
          {name}
        </span>
        {label ? (
          <span className="ms-auto text-meta text-muted-foreground">
            {label}
          </span>
        ) : null}
        {typeof window !== "undefined" && window.staaashDownloads ? (
          <Transfers />
        ) : null}
      </header>
      <main
        className={cn(
          "mx-auto grid w-full flex-1 content-start gap-5 px-5 pt-4 pb-12",
          width === "narrow" ? "max-w-md" : "max-w-6xl",
        )}
      >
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
