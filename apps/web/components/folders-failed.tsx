import { Button } from "@staaash/ui/components/button";

/** In place of a folder list that did not load. */
export function FoldersFailed({ onRetry }: { onRetry: () => void }) {
  return (
    <div className="grid justify-items-start gap-2 px-2 py-3" role="status">
      <p className="m-0 text-meta text-destructive-foreground">
        Couldn't load your folders.
      </p>
      <Button size="sm" variant="outline" onClick={onRetry}>
        Try again
      </Button>
    </div>
  );
}
