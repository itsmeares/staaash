import type * as React from "react";

import { cn } from "@staaash/ui/utils";

export function WorkspacePage({
  className,
  ...props
}: React.ComponentProps<"div">) {
  return (
    <div
      className={cn("grid gap-5.5 max-lg:min-w-0", className)}
      data-slot="workspace-page"
      {...props}
    />
  );
}
