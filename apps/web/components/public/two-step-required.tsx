import { type TwoStepScreen, TwoStepSetup } from "@/components/two-step";
import { appPath } from "@/lib/app-path";
import { Button } from "@staaash/ui/components/button";

import { EntryShell } from "./entry-shell";

const pageFrame = ({ title, body, action }: TwoStepScreen) => (
  <>
    <h1 className="m-0 font-heading text-xl leading-none font-semibold">
      {title}
    </h1>
    {body}
    {action ? <div className="mt-2 grid">{action}</div> : null}
  </>
);

/** The owner wants two-step sign-in, so it comes before everything else. */
export function TwoStepRequired({
  instanceName,
  next,
  onCodes,
}: {
  instanceName: string;
  next: string | undefined;
  onCodes: () => void;
}) {
  return (
    <EntryShell instanceName={instanceName}>
      <div className="w-[min(100%,380px)] rounded-2xl border border-border bg-background/90 backdrop-blur-md has-data-wide:w-[min(100%,680px)]">
        <section className="grid gap-4 p-6 *:min-w-0">
          <TwoStepSetup
            frame={pageFrame}
            onCodes={onCodes}
            // The entry page knows where to go: the rest of setup, or the drive.
            onDone={() =>
              window.location.assign(
                appPath(next ? `/?next=${encodeURIComponent(next)}` : "/"),
              )
            }
          />
        </section>
        <form
          action={appPath("/api/auth/sign-out")}
          className="flex items-center justify-between gap-4 border-t border-border py-3 ps-6 pe-4"
          method="post"
        >
          <span className="text-label text-muted-foreground">
            Everyone on {instanceName} uses two-step sign-in
          </span>
          <Button size="sm" type="submit" variant="ghost">
            Sign out
          </Button>
        </form>
      </div>
    </EntryShell>
  );
}
