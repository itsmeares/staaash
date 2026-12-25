import { Download, MoreHorizontal, RotateCcw, Trash2 } from "lucide-react";
import { useEffect, useState } from "react";

import { confirmAction } from "@/components/confirm-dialog";
import { DetailsSection } from "@/components/file-list/details-panel";
import { useTime } from "@/components/time-provider";
import { formatDateTime, formatRelativeTime } from "@/lib/time";
import { startValidatedDownload } from "@/lib/transfers/download";
import { api, read } from "@/lib/api";
import type { Plain } from "@/lib/plain";
import type { filesService } from "@/server/files/service";
import { Button } from "@staaash/ui/components/button";
import {
  Menu,
  MenuItem,
  MenuPopup,
  MenuTrigger,
} from "@staaash/ui/components/menu";
import { toast } from "@staaash/ui/components/toast";
import { cn } from "@staaash/ui/utils";

import { submitStorageMutationPost } from "../../storage-mutation-submit";
import { formatWorkspaceFileSize } from "../workspace-item-helpers";

type VersionList = Plain<
  Awaited<ReturnType<typeof filesService.listFileVersions>>
>;
type FileVersion = VersionList["versions"][number];

const loadVersions = (fileId: string, signal: AbortSignal) =>
  read(
    api.api.files.files[":fileId"].versions.$get(
      { param: { fileId } },
      { init: { cache: "no-store", signal } },
    ),
  ) as Promise<VersionList>;

/** How long older versions stay, under the list. */
const keepingNote = ({ versions, retentionDays }: VersionList) => {
  if (versions.length === 0)
    return `When this file is replaced, the old content stays here for ${retentionDays} days.`;
  const kept = versions.some((version) => version.keptUntilDeleted)
    ? " Kept ones stay until you delete them."
    : "";
  return `Each version stays ${retentionDays} days after it's replaced.${kept}`;
};

const errorText = (error: unknown) =>
  error instanceof Error ? error.message : undefined;

function Dot({ current }: { current?: boolean }) {
  return (
    <span
      aria-hidden
      className={cn(
        "absolute top-1.5 left-0 size-2.75 rounded-full border-2 border-muted-foreground bg-card",
        current && "border-primary bg-primary",
      )}
    />
  );
}

/**
 * The file's older contents, newest first, under the current one. Restore
 * swaps one back in and keeps the current content as a version.
 */
export function FileVersionsSection({
  file,
  onChanged,
}: {
  file: {
    id: string;
    sizeBytes: number;
    storageRevision?: number;
    modifiedAt: Date | string;
    contentMissing?: boolean;
  };
  onChanged: () => void;
}) {
  const { now, timeZone, clock } = useTime();
  const [list, setList] = useState<VersionList | null>(null);
  const [failed, setFailed] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [reload, setReload] = useState(0);
  const base = `/api/files/files/${file.id}/versions`;

  useEffect(() => {
    const controller = new AbortController();
    setFailed(false);
    loadVersions(file.id, controller.signal)
      .then(setList)
      .catch(() => {
        if (!controller.signal.aborted) setFailed(true);
      });
    return () => controller.abort();
  }, [file.id, file.storageRevision, reload]);

  const when = (value: Date | string) => (
    <span title={formatDateTime(value, timeZone, clock)}>
      {formatRelativeTime(value, now, timeZone, "long")}
    </span>
  );

  const restore = async (version: FileVersion) => {
    setBusyId(version.id);
    try {
      const revision = file.storageRevision;
      await submitStorageMutationPost({
        action: `${base}/${version.id}/restore${revision === undefined ? "" : `?ifRevision=${revision}`}`,
        logicalAction: `restore-version:${file.id}:${version.id}`,
      });
      toast.success("Version restored", {
        description: file.contentMissing
          ? "The file has content again."
          : "The content it replaced is now in Versions.",
      });
    } catch (error) {
      toast.error("Couldn't restore this version", {
        description: errorText(error),
      });
    } finally {
      setBusyId(null);
      // Also after a failure: a newer revision elsewhere makes the next try fail too.
      onChanged();
      setReload((value) => value + 1);
    }
  };

  const remove = async (version: FileVersion) => {
    const confirmed = await confirmAction({
      title: "Delete this version?",
      description: `It's removed for good and frees ${formatWorkspaceFileSize(version.sizeBytes)} of storage.`,
      confirmLabel: "Delete version",
      destructive: true,
    });
    if (!confirmed) return;
    setBusyId(version.id);
    try {
      await submitStorageMutationPost({
        action: `${base}/${version.id}/delete`,
        logicalAction: `delete-version:${file.id}:${version.id}`,
      });
      toast.success("Version deleted");
    } catch (error) {
      toast.error("Couldn't delete this version", {
        description: errorText(error),
      });
    } finally {
      setBusyId(null);
      setReload((value) => value + 1);
    }
  };

  const download = async (version: FileVersion) => {
    try {
      await startValidatedDownload(
        `${base}/${version.id}/download`,
        "Version download failed",
      );
    } catch (error) {
      toast.error(errorText(error) ?? "Version download failed", {
        retry: () => void download(version),
      });
    }
  };

  const versions = list?.versions ?? [];
  return (
    <DetailsSection title="Versions">
      <ol
        className={cn(
          "relative m-0 grid list-none gap-3 p-0 text-meta",
          versions.length > 0 &&
            "before:absolute before:top-3 before:bottom-3 before:left-[5px] before:w-px before:bg-border",
        )}
      >
        <li className="relative grid ps-5">
          <Dot current />
          <span className="font-medium">Current</span>
          {file.contentMissing ? (
            <span className="text-destructive-foreground">Content missing</span>
          ) : (
            <span className="text-muted-foreground">
              {when(file.modifiedAt)} ·{" "}
              {formatWorkspaceFileSize(file.sizeBytes)}
            </span>
          )}
        </li>
        {versions.map((version) => (
          <li
            className="relative flex items-center gap-2 ps-5"
            key={version.id}
          >
            <Dot />
            <span className="grid min-w-0 flex-1">
              <span className="truncate">{when(version.savedAt)}</span>
              <span
                className={
                  version.available
                    ? "text-muted-foreground"
                    : "text-destructive-foreground"
                }
              >
                {!version.available
                  ? "Damaged. Only Delete works."
                  : version.keptUntilDeleted
                    ? `${formatWorkspaceFileSize(version.sizeBytes)} · Kept`
                    : formatWorkspaceFileSize(version.sizeBytes)}
              </span>
            </span>
            <Button
              disabled={busyId !== null || !version.available}
              size="xs"
              variant="outline"
              onClick={() => void restore(version)}
            >
              <RotateCcw aria-hidden />
              Restore
            </Button>
            <Menu>
              <MenuTrigger
                aria-label="More for this version"
                disabled={busyId !== null}
                render={<Button size="icon-xs" variant="ghost-muted" />}
              >
                <MoreHorizontal aria-hidden />
              </MenuTrigger>
              <MenuPopup align="end">
                <MenuItem
                  disabled={!version.available}
                  onClick={() => void download(version)}
                >
                  <Download aria-hidden />
                  Download
                </MenuItem>
                <MenuItem
                  variant="destructive"
                  onClick={() => void remove(version)}
                >
                  <Trash2 aria-hidden />
                  Delete
                </MenuItem>
              </MenuPopup>
            </Menu>
          </li>
        ))}
      </ol>
      {failed ? (
        <p className="m-0 text-label text-destructive-foreground" role="status">
          Couldn't load older versions.
        </p>
      ) : list ? (
        <p className="m-0 text-label text-muted-foreground">
          {keepingNote(list)}
        </p>
      ) : null}
    </DetailsSection>
  );
}
