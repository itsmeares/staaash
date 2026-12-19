import { RefreshCw } from "lucide-react";

import { Alert, AlertAction, AlertTitle } from "@staaash/ui/components/alert";
import { Button } from "@staaash/ui/components/button";

/**
 * The open file got new content somewhere else. Nothing on screen is swapped
 * by itself: with unsaved edits the person compares, otherwise reloads.
 */
export function FileChangedNotice({
  unsaved = false,
  className,
  onAction,
}: {
  unsaved?: boolean;
  className?: string;
  onAction: () => void;
}) {
  return (
    <Alert className={className} role="status" variant="info">
      <RefreshCw aria-hidden />
      <AlertTitle>
        {unsaved
          ? "This file changed while you were editing"
          : "This file changed"}
      </AlertTitle>
      <AlertAction>
        <Button size="xs" variant="outline" onClick={onAction}>
          {unsaved ? "Compare" : "Reload"}
        </Button>
      </AlertAction>
    </Alert>
  );
}
