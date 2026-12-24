import { appPath } from "@/lib/app-path";
import { useSuspenseQuery } from "@tanstack/react-query";
import { createFileRoute, redirect } from "@tanstack/react-router";
import { useCallback, useEffect, useRef, useState } from "react";
import { z } from "zod";

import { raiseCurtain } from "@/components/curtain";
import { startPath } from "@/lib/start-page";
import { SignIn } from "@/components/public/entry-experience";
import { FirstRun } from "@/components/public/first-run";
import { RestorePicker } from "@/components/public/restore-picker";
import { RestoreScreen } from "@/components/public/restore-progress";
import { TwoStepRequired } from "@/components/public/two-step-required";
import { getSafeLocalPath } from "@/lib/local-path";
import { entryQuery } from "@/src/queries";

const POLL_MS = 1_500;

function EntryPage() {
  const { next, error } = Route.useSearch();
  const [isPicking, setIsPicking] = useState(false);
  const { data } = useSuspenseQuery({
    ...entryQuery,
    refetchInterval: ({ state }) =>
      state.data?.state === "restoring" || isPicking ? POLL_MS : false,
  });
  const stopPicking = useCallback(() => setIsPicking(false), []);
  const wasRestoring = useRef(false);
  useEffect(() => {
    if (wasRestoring.current && data.state === "sign-in")
      raiseCurtain("Your drive is back.", "/");
    wasRestoring.current = data.state === "restoring";
    if (data.state === "restoring") setIsPicking(false);
  }, [data.state]);
  // Setup is done by then, but the recovery codes are only shown once.
  const [showingCodes, setShowingCodes] = useState(false);

  if (data.state === "signed-in") {
    if (data.twoStepDue || showingCodes) {
      return (
        <TwoStepRequired
          instanceName={data.instanceName}
          next={next}
          onCodes={() => setShowingCodes(true)}
        />
      );
    }
    return (
      <FirstRun
        displayName={data.displayName}
        initialPreviews={data.previews}
        instanceName={data.instanceName}
        kind={data.firstRun!}
        next={next}
      />
    );
  }
  // The root shows its page instead.
  if (data.state === "files-missing") return null;
  if (data.state === "restoring") {
    return <RestoreScreen restore={data.restore} />;
  }
  if (data.state === "setup" && isPicking) {
    return <RestorePicker found={data.found} onBack={stopPicking} />;
  }
  if (data.state === "setup") {
    return (
      <FirstRun
        instanceName={data.instanceName}
        kind="owner-setup"
        onRestore={() => setIsPicking(true)}
      />
    );
  }
  return (
    <SignIn
      initialError={error}
      instanceName={data.instanceName}
      next={next}
      passkeys={data.passkeys}
      sso={data.sso}
    />
  );
}

export const Route = createFileRoute("/")({
  // Without ?next, sign-in goes to the person's start page.
  validateSearch: z.object({
    next: z.string().optional().transform(getSafeLocalPath),
    // Why single sign-on sent them back, such as having no account.
    error: z.string().max(300).optional(),
  }),
  loaderDeps: ({ search }) => search,
  loader: async ({ context, deps }) => {
    const entry = await context.queryClient.fetchQuery({
      ...entryQuery,
      staleTime: 0,
    });
    if (entry.state === "signed-in" && !entry.firstRun && !entry.twoStepDue) {
      const href = deps.next ?? startPath(entry.startPage);
      // A document load skips the router, so it needs the base path itself.
      throw href.startsWith("/api/")
        ? redirect({ href: appPath(href), reloadDocument: true })
        : redirect({ href });
    }
  },
  component: EntryPage,
});
