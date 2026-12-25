import { HardDriveDownload } from "lucide-react";

import { CopyBlock } from "@/components/copy-block";
import { helpLinks } from "@/lib/help-links";
import { Button } from "@staaash/ui/components/button";

export const BACKUP_GUIDE = `${helpLinks.guides}backup-and-restore/`;
const DOCKER_LINES = `services:
  worker:
    volumes:
      - /mnt/backup-drive:/backups/backup-drive`;
const WINDOWS_LINES = "BACKUP_FOLDERS='E:\\Staaash backups'";

/** How to give the worker a folder on another drive. */
export function AddBackupDrive({
  isWindows,
  title = "Add a backup drive",
}: {
  isWindows: boolean;
  title?: string;
}) {
  return (
    <div className="grid gap-4 px-5 py-5">
      <div className="flex items-start gap-3.5">
        <span className="flex size-9 shrink-0 items-center justify-center rounded-full bg-primary/14 text-primary-ink">
          <HardDriveDownload aria-hidden className="size-4" />
        </span>
        <div className="grid gap-1">
          <h2 className="m-0 text-body font-semibold">{title}</h2>
          <p className="m-0 text-meta text-muted-foreground">
            {isWindows ? (
              <>
                Add this line to <code className="text-label">staaash.env</code>{" "}
                with your own folder, then restart the Staaash worker. Separate
                more folders with a semicolon.
              </>
            ) : (
              <>
                Put this in a file called{" "}
                <code className="text-label">compose.override.yml</code>, next
                to <code className="text-label">docker-compose.yml</code>, with
                your own folder before the colon. Then run{" "}
                <code className="text-label">docker compose up -d</code>. Use
                one line per drive.
              </>
            )}
          </p>
        </div>
      </div>
      <CopyBlock
        label="settings"
        text={isWindows ? WINDOWS_LINES : DOCKER_LINES}
      />
      <Button
        className="justify-self-start"
        render={
          <a href={BACKUP_GUIDE} rel="noopener noreferrer" target="_blank" />
        }
        size="sm"
        variant="outline"
      >
        Read the guide
      </Button>
    </div>
  );
}
