import { Button } from "@staaash/ui/components/button";

import { AppLink } from "@/components/app-link";

export function WorkspaceNotFound() {
  return (
    <div className="grid min-h-[60dvh] place-content-center justify-items-center gap-4 text-center">
      <h1 className="m-0 font-heading text-headline font-semibold">
        This page doesn&apos;t exist
      </h1>
      <div className="flex gap-2">
        <Button variant="ghost" onClick={() => history.back()}>
          Back
        </Button>
        <Button render={<AppLink href="/files" />}>Go to Files</Button>
      </div>
    </div>
  );
}
