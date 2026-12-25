import {
  Activity as ActivityIcon,
  ArrowDown,
  ArrowUp,
  Check,
  ChevronRight,
  CircleAlert,
  Clock,
  Ellipsis,
  FolderOpen,
  Info,
  Link as LinkIcon,
  Pause,
  PenLine,
  RotateCw,
  TriangleAlert,
  WifiOff,
  X,
} from "lucide-react";
import { useState, type ReactNode } from "react";

import { formatBytes } from "@/lib/format-bytes";
import { Alert, AlertDescription } from "@staaash/ui/components/alert";
import { Button } from "@staaash/ui/components/button";
import {
  Collapsible,
  CollapsiblePanel,
  CollapsibleTrigger,
} from "@staaash/ui/components/collapsible";
import {
  ContextMenu,
  ContextMenuItem,
  ContextMenuPopup,
  ContextMenuTrigger,
} from "@staaash/ui/components/context-menu";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "@staaash/ui/components/dialog";
import {
  Menu,
  MenuItem,
  MenuPopup,
  MenuTrigger,
} from "@staaash/ui/components/menu";
import {
  Popover,
  PopoverPopup,
  PopoverTrigger,
} from "@staaash/ui/components/popover";
import { Tabs, TabsList, TabsTab } from "@staaash/ui/components/tabs";
import { toastManager } from "@staaash/ui/components/toast";
import { ItemTypeIcon } from "@staaash/ui/item-type-icon";
import { getItemVisual } from "@staaash/ui/item-visuals";

import { statusLine, syncDetail, uploadTimeLeft } from "../shared/status";
import type {
  Activity,
  AppState,
  Conflict,
  Issue,
  SyncPair,
  WaitingFile,
} from "../shared/types";
import { OPEN_FILES_PAIR } from "../shared/types";
import { PauseButton } from "./pause";
import type { Page } from "./shell";
import { desktop } from "./state";

const fileName = (rel: string) => rel.slice(rel.lastIndexOf("/") + 1);
const parentOf = (rel: string) =>
  rel.slice(0, Math.max(0, rel.lastIndexOf("/")));

// Only the file's look depends on this, so the common types are enough.
const MIME_BY_EXTENSION: [RegExp, string][] = [
  [/\.(png|jpe?g|gif|webp|avif|svg)$/i, "image/"],
  [/\.(mp4|mov|mkv|webm|avi)$/i, "video/"],
  [/\.(mp3|flac|wav|ogg|m4a)$/i, "audio/"],
  [/\.pdf$/i, "pdf"],
  [/\.(txt|md|docx?|odt|rtf|json|csv)$/i, "text/"],
  [/\.(zip|tar|gz|7z|rar)$/i, "zip"],
];
const fileVisual = (rel: string) =>
  getItemVisual(
    "file",
    MIME_BY_EXTENSION.find(([pattern]) => pattern.test(rel))?.[1],
    fileName(rel),
  );

const ago = (at: number) => {
  const minutes = Math.floor((Date.now() - at) / 60_000);
  if (minutes < 1) return "Just now";
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.floor(minutes / 60);
  return hours < 24 ? `${hours} hr ago` : `${Math.floor(hours / 24)} d ago`;
};

const stopFolder = async (pairId: string, folder: string) => {
  const error = await desktop
    .editPair(pairId, { remove: true })
    .then((result) => result.error, why);
  toastManager.add(
    error
      ? {
          type: "error",
          title: `Couldn't stop syncing ${folder}`,
          description: error,
        }
      : {
          type: "success",
          title: `Stopped syncing ${folder}`,
          description: "Your files are still on this computer.",
        },
  );
};

// Each kind of problem offers its own way out.
// fallow-ignore-next-line complexity
function IssueRow({
  issue,
  folder,
  onNavigate,
}: {
  issue: Issue;
  folder: string;
  onNavigate: (page: Page) => void;
}) {
  const emptied = issue.kind === "folder-emptied";
  return (
    <li className="mx-3 mb-2 grid gap-2 rounded-xl bg-warning/8 px-4 py-3">
      <div className="flex gap-2.5">
        <TriangleAlert
          aria-hidden
          className="mt-0.5 size-4 shrink-0 text-warning-foreground"
        />
        <div className="min-w-0">
          {issue.rel ? (
            <p className="m-0 truncate text-body font-medium">
              {fileName(issue.rel)}
            </p>
          ) : null}
          <p className="m-0 text-meta text-muted-foreground">{issue.message}</p>
        </div>
      </div>
      {emptied ? (
        <div className="flex gap-2 ps-6.5">
          <Button
            size="xs"
            variant="outline"
            onClick={() =>
              void desktop.resolvePair(issue.pairId, "download-again")
            }
          >
            Bring them back
          </Button>
          <Button
            size="xs"
            variant="ghost-destructive"
            onClick={() => void desktop.resolvePair(issue.pairId, "apply")}
          >
            Delete them
          </Button>
        </div>
      ) : issue.kind === "quota" || issue.kind === "server-folder-gone" ? (
        <div className="flex gap-2 ps-6.5">
          <Button
            size="xs"
            variant="outline"
            onClick={() => void desktop.openStaaash()}
          >
            Open drive
          </Button>
          {issue.kind === "server-folder-gone" ? (
            <Button
              size="xs"
              variant="outline"
              onClick={() => void stopFolder(issue.pairId, folder)}
            >
              Stop syncing
            </Button>
          ) : null}
        </div>
      ) : issue.kind === "error" ? null : (
        <div className="ps-6.5">
          <Button
            size="xs"
            variant="outline"
            onClick={() =>
              onNavigate(issue.kind === "disk-full" ? "settings" : "folders")
            }
          >
            {issue.kind === "disk-full" ? "Open settings" : "Open folders"}
          </Button>
        </div>
      )}
    </li>
  );
}

/** A synced folder as a file's place starts with it. */
const folderName = (state: AppState, pairId: string) => {
  const label = state.settings.pairs.find(
    (pair) => pair.id === pairId,
  )?.remoteLabel;
  if (pairId === OPEN_FILES_PAIR) return "Opened from the drive";
  return label === "Your whole drive" ? "Your drive" : (label ?? "");
};

/** Where a file sits: its synced folder, then the folders inside it. */
const placeOf = (folder: string, rel: string) => {
  const inside = parentOf(rel);
  return inside ? `${folder}/${inside}` : folder;
};

/** A file's icon, name, and place, with an optional line saying why. */
function FileLabel({
  rel,
  place,
  folder = false,
  mark,
  note,
}: {
  rel: string;
  place: string;
  folder?: boolean;
  mark?: ReactNode;
  note?: string;
}) {
  return (
    <>
      <ItemTypeIcon
        className="grid size-8.5 shrink-0 place-items-center rounded-[0.625rem]"
        size={17}
        visual={
          folder
            ? getItemVisual("folder", null, fileName(rel))
            : fileVisual(rel)
        }
      />
      <span className="min-w-0 flex-1">
        <span className="block truncate text-body font-medium">
          {fileName(rel)}
        </span>
        <span className="mt-0.5 flex min-w-0 items-center gap-1.5 text-label text-muted-foreground">
          {mark}
          <span className="truncate">{place}</span>
        </span>
        {note ? (
          <span className="mt-0.5 block text-label text-muted-foreground">
            {note}
          </span>
        ) : null}
      </span>
    </>
  );
}

/** A file moving, done, or still waiting for its turn. */
function ActivityRow({
  activity,
  folder,
  paused = false,
  onStop,
}: {
  activity: Activity | WaitingFile;
  folder: string;
  paused?: boolean;
  onStop: () => void;
}) {
  const Direction = activity.direction === "up" ? ArrowUp : ArrowDown;
  const name = fileName(activity.rel);
  // A download that has not started has nothing on this computer to show.
  const local = "state" in activity || activity.direction === "up";
  const open = () => void desktop.openFolder(activity.pairId, activity.rel);
  return (
    <ContextMenu>
      <ContextMenuTrigger
        render={
          <li className="flex items-center gap-3 px-5 py-2 hover:bg-hover has-focus-visible:bg-hover" />
        }
      >
        {/* The status sits outside the button: its info icon is a button too. */}
        <button
          className="flex min-w-0 flex-1 cursor-pointer items-center gap-3 border-0 bg-transparent p-0 text-start text-foreground focus-visible:outline-none disabled:cursor-default"
          disabled={!local}
          type="button"
          onClick={open}
        >
          <FileLabel
            mark={<Direction aria-hidden className="size-3 shrink-0" />}
            place={placeOf(folder, activity.rel)}
            rel={activity.rel}
          />
        </button>
        <RowEnd activity={activity} name={name} onStop={onStop} />
      </ContextMenuTrigger>
      <RowMenu
        activity={activity}
        paused={paused}
        onOpen={local ? open : null}
        onStop={onStop}
      />
    </ContextMenu>
  );
}

function RowMenu({
  activity,
  paused,
  onOpen,
  onStop,
}: {
  activity: Activity | WaitingFile;
  paused: boolean;
  onOpen: (() => void) | null;
  onStop: () => void;
}) {
  const stopped =
    "state" in activity &&
    (activity.state === "failed" || activity.state === "waiting");
  return (
    <ContextMenuPopup>
      {stopped ? (
        <ContextMenuItem
          disabled={paused}
          onClick={() => void desktop.syncNow()}
        >
          <RotateCw aria-hidden />
          {paused ? "Resume to retry" : "Retry"}
        </ContextMenuItem>
      ) : null}
      {onOpen ? (
        <ContextMenuItem onClick={onOpen}>
          <FolderOpen aria-hidden />
          Show in folder
        </ContextMenuItem>
      ) : null}
      <ContextMenuItem onClick={onStop}>
        <X aria-hidden />
        Stop syncing this file
      </ContextMenuItem>
    </ContextMenuPopup>
  );
}

/** Progress or size with an X while a file can be stopped; else how it ended. */
function RowEnd({
  activity,
  name,
  onStop,
}: {
  activity: Activity | WaitingFile;
  name: string;
  onStop: () => void;
}) {
  if ("state" in activity && activity.state !== "active") {
    return <ActivityEnd activity={activity} />;
  }
  return (
    <>
      {"state" in activity ? (
        <ActivityProgress activity={activity} />
      ) : (
        <span className="shrink-0 text-meta text-muted-foreground">
          {formatBytes(activity.bytes)}
        </span>
      )}
      <Button
        aria-label={`Stop syncing ${name}`}
        size="icon-sm"
        variant="ghost-muted"
        onClick={onStop}
      >
        <X />
      </Button>
    </>
  );
}

const ended: Partial<
  Record<Activity["state"], { label: string; tone: string }>
> = {
  failed: { label: "Failed", tone: "text-destructive-foreground" },
  waiting: { label: "Waiting", tone: "text-muted-foreground" },
};

function ActivityEnd({ activity }: { activity: Activity }) {
  const stopped = ended[activity.state];
  return (
    <span className="shrink-0 text-end">
      <span
        className={`flex items-center justify-end gap-1 text-meta ${stopped?.tone ?? ""}`}
      >
        {stopped?.label ?? formatBytes(activity.bytes)}
        {stopped && activity.reason ? (
          <ReasonInfo reason={activity.reason} />
        ) : null}
      </span>
      <span className="mt-0.5 block text-label text-muted-foreground">
        {ago(activity.at)}
      </span>
    </span>
  );
}

function ReasonInfo({ reason }: { reason: string }) {
  return (
    <Popover>
      <PopoverTrigger
        aria-label={`Why: ${reason}`}
        className="grid size-5 cursor-pointer place-items-center rounded-full border-0 bg-transparent p-0 text-inherit hover:bg-foreground/8 focus-visible:bg-foreground/8 focus-visible:outline-none"
        delay={100}
        openOnHover
      >
        <Info aria-hidden className="size-3.5" />
      </PopoverTrigger>
      <PopoverPopup align="end" className="max-w-64" side="top" tooltipStyle>
        {reason}
      </PopoverPopup>
    </Popover>
  );
}

function ActivityProgress({ activity }: { activity: Activity }) {
  const percent = activity.bytes
    ? Math.min(100, Math.round((activity.doneBytes / activity.bytes) * 100))
    : 100;
  return (
    <span className="w-28 shrink-0 max-[37.5rem]:w-16">
      <span className="block h-1 overflow-hidden rounded-full bg-foreground/8">
        <span
          className="block h-full rounded-full bg-primary"
          style={{ width: `${percent}%` }}
        />
      </span>
      <span className="mt-1 block text-end text-label whitespace-nowrap text-muted-foreground">
        {activity.checking ? (
          <>
            <span className="max-[37.5rem]:hidden">Server is checking</span>
            <span className="min-[37.5rem]:hidden">Checking</span>
          </>
        ) : (
          <>
            {percent}%
            <span className="max-[37.5rem]:hidden">
              {" "}
              of {formatBytes(activity.bytes)}
            </span>
          </>
        )}
      </span>
    </span>
  );
}

type Stoppable = Pick<Activity, "pairId" | "rel">;

const why = (failure: unknown) =>
  failure instanceof Error ? failure.message : String(failure);

/** Skips the file's path; resolves to why that failed, or null. */
const skipFile = (file: Stoppable) =>
  desktop
    .editPair(file.pairId, { skipPath: file.rel })
    .then(({ error }) => error, why);

/**
 * Leaves one file out of its pair by path, as the folder chooser leaves out
 * folders. The engine takes a waiting file out of the line, or cancels its
 * upload, and leaves it alone on both sides.
 */
function StopSyncDialog({
  file,
  failed,
  asking,
  onClose,
}: {
  file: Stoppable;
  failed: string | null;
  /** Whether stopping asks first; only then is "Don't ask again" offered. */
  asking: boolean;
  onClose: () => void;
}) {
  const [error, setError] = useState(failed);
  const [saving, setSaving] = useState(false);
  const [quiet, setQuiet] = useState(false);
  const stop = async () => {
    setSaving(true);
    const problem = await skipFile(file);
    setSaving(false);
    if (problem) {
      setError(problem);
      return;
    }
    if (quiet) {
      // The file is skipped either way; pressing Stop again only retries this.
      const saved = await desktop
        .updateSettings({ confirmStopSync: false })
        .then(() => null, why);
      if (saved) {
        setError(`Stopped, but "Don't ask again" wasn't saved. ${saved}`);
        return;
      }
    }
    onClose();
  };
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogPopup className="sm:max-w-100">
        <DialogHeader>
          <DialogTitle>Stop syncing this file?</DialogTitle>
          <DialogDescription className="wrap-anywhere">
            <span className="font-medium text-foreground">
              {fileName(file.rel)}
            </span>{" "}
            stays as it is now, on this computer and on the server. To sync it
            again, open its folder's Not syncing list in Folders.
          </DialogDescription>
          {error ? (
            <p className="m-0 text-meta text-destructive-foreground">{error}</p>
          ) : null}
        </DialogHeader>
        <DialogFooter className="sm:items-center">
          {asking ? (
            <label className="flex cursor-pointer items-center gap-2 text-meta text-muted-foreground sm:me-auto">
              <input
                checked={quiet}
                className="size-4 shrink-0 accent-primary"
                type="checkbox"
                onChange={(event) => setQuiet(event.target.checked)}
              />
              Don't ask again
            </label>
          ) : null}
          <Button variant="outline" onClick={onClose}>
            Cancel
          </Button>
          <Button loading={saving} onClick={() => void stop()}>
            Stop syncing
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

/**
 * Stops one file, asking first unless the person turned that off. A failed
 * stop opens the dialog with the reason. Render `dialog` inside the dialog a
 * request comes from, so the two nest.
 */
function useStopSync(asking: boolean) {
  const [stopping, setStopping] = useState<{
    file: Stoppable;
    failed: string | null;
  } | null>(null);
  const request = (file: Stoppable) => {
    if (asking) {
      setStopping({ file, failed: null });
      return;
    }
    void skipFile(file).then((problem) => {
      if (problem) setStopping({ file, failed: problem });
    });
  };
  const dialog = stopping ? (
    <StopSyncDialog
      asking={asking}
      failed={stopping.failed}
      file={stopping.file}
      onClose={() => setStopping(null)}
    />
  ) : null;
  return { request, dialog };
}

type WaitingOrder = "next" | "biggest";

/** How many waiting files the list leaves out. */
function NotListed({
  count,
  listed,
  order,
}: {
  count: number;
  listed: number;
  order: WaitingOrder;
}) {
  const hidden = count - listed;
  // The count and the lists arrive apart; with no rows, a "more" line has
  // nothing to follow.
  if (listed === 0 || hidden <= 0) return null;
  return (
    <p className="m-0 px-5 pt-2 text-label text-muted-foreground">
      {order === "next"
        ? `${hidden.toLocaleString()} more after these.`
        : `${hidden.toLocaleString()} smaller file${hidden === 1 ? " is" : "s are"} not listed.`}
    </p>
  );
}

/** The files waiting for their turn, with a way to drop any of them. */
function WaitingDialog({
  state,
  count,
  folderOf,
  onClose,
}: {
  state: AppState;
  count: number;
  folderOf: (pairId: string) => string;
  onClose: () => void;
}) {
  const [order, setOrder] = useState<WaitingOrder>("next");
  const stopSync = useStopSync(state.settings.confirmStopSync);
  const files = state.status?.waitingFiles[order] ?? [];
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogPopup className="sm:max-w-120">
        <DialogHeader>
          <DialogTitle>
            {count.toLocaleString()} file{count === 1 ? "" : "s"} waiting
          </DialogTitle>
          <Tabs
            className="mt-2"
            value={order}
            onValueChange={(next) => {
              if (next === "next" || next === "biggest") setOrder(next);
            }}
          >
            <TabsList aria-label="Order" size="sm">
              <TabsTab value="next">Next up</TabsTab>
              <TabsTab value="biggest">Biggest</TabsTab>
            </TabsList>
          </Tabs>
        </DialogHeader>
        <DialogPanel className="px-1">
          {files.length > 0 ? (
            <ul aria-label="Waiting files" className="m-0 list-none p-0">
              {files.map((file) => (
                <ActivityRow
                  activity={file}
                  folder={folderOf(file.pairId)}
                  key={`${file.pairId}:${file.rel}`}
                  onStop={() => stopSync.request(file)}
                />
              ))}
            </ul>
          ) : (
            <p className="m-0 px-6 py-6 text-center text-body text-muted-foreground">
              Nothing is waiting now.
            </p>
          )}
          <NotListed count={count} listed={files.length} order={order} />
        </DialogPanel>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            Done
          </Button>
        </DialogFooter>
        {stopSync.dialog}
      </DialogPopup>
    </Dialog>
  );
}

// A problem with a whole folder gets its own card; one file's goes in the list.
const FOLDER_KINDS = new Set<Issue["kind"]>([
  "quota",
  "disk-full",
  "folder-missing",
  "folder-emptied",
  "server-folder-gone",
]);
const needsCard = (issue: Issue) => !issue.rel || FOLDER_KINDS.has(issue.kind);

/** What sync leaves out, for one folder or, with `pairId` null, for all. */
const notSyncing = (state: AppState, pairId: string | null) => {
  const mine = (each: { pairId: string }) =>
    pairId === null || each.pairId === pairId;
  return {
    cantSync: (state.status?.issues ?? []).filter(
      (issue) => !needsCard(issue) && mine(issue),
    ),
    stopped: state.settings.pairs.filter((pair) => mine({ pairId: pair.id })),
    links: (state.status?.links ?? []).filter(mine),
  };
};

const stopCount = (pair: SyncPair) =>
  (pair.skipFolders?.length ?? 0) + (pair.skipPaths?.length ?? 0);

/** How many items the Not syncing list shows for one folder. */
export const notSyncingCount = (state: AppState, pairId: string) => {
  const { cantSync, stopped, links } = notSyncing(state, pairId);
  return (
    cantSync.length +
    stopped.reduce((sum, pair) => sum + stopCount(pair), 0) +
    links.length
  );
};

const plural = (count: number, one: string, many = `${one}s`) =>
  `${count.toLocaleString()} ${count === 1 ? one : many}`;

function SectionTitle({ title, count }: { title: string; count: number }) {
  return (
    <h3 className="m-0 flex items-center gap-2 px-5 pt-3 pb-1 text-label font-medium text-muted-foreground">
      <span className="min-w-0 truncate">{title}</span>
      <span className="font-normal tabular-nums">{count.toLocaleString()}</span>
    </h3>
  );
}

const ROW = "flex min-h-10 items-center gap-2.5 px-5 py-1";

/** The small file tile these lists share. */
function Tile({ rel, folder = false }: { rel: string; folder?: boolean }) {
  return (
    <ItemTypeIcon
      className="grid size-7 shrink-0 place-items-center rounded-lg"
      size={15}
      visual={
        folder ? getItemVisual("folder", null, fileName(rel)) : fileVisual(rel)
      }
    />
  );
}

/** Show in folder, or Rename on the server for an item only the server has, then Stop syncing. */
function CantSyncMenu({ issue, onStop }: { issue: Issue; onStop: () => void }) {
  return (
    <Menu>
      <MenuTrigger
        render={
          <Button
            aria-label={`More for ${fileName(issue.rel)}`}
            size="icon-sm"
            variant="ghost-muted"
          />
        }
      >
        <Ellipsis />
      </MenuTrigger>
      <MenuPopup align="end">
        {issue.remoteId !== undefined ? (
          <MenuItem onClick={() => void desktop.openStaaash()}>
            <PenLine aria-hidden />
            Rename on the server
          </MenuItem>
        ) : (
          <MenuItem
            onClick={() => void desktop.openFolder(issue.pairId, issue.rel)}
          >
            <FolderOpen aria-hidden />
            Show in folder
          </MenuItem>
        )}
        <MenuItem onClick={onStop}>
          <X aria-hidden />
          Stop syncing
        </MenuItem>
      </MenuPopup>
    </Menu>
  );
}

/** Groups items by a key, keeping the order each key first appears in. */
const groupBy = <T,>(items: T[], key: (item: T) => string) => {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const group = groups.get(key(item));
    if (group) group.push(item);
    else groups.set(key(item), [item]);
  }
  return [...groups];
};

/** The folders links sit in, each with how many. */
const linkFolders = (links: Issue[], folderOf: (pairId: string) => string) =>
  groupBy(links, (link) => `${link.pairId}\u0000${parentOf(link.rel)}`).map(
    ([key, inside]) => ({
      key,
      place: placeOf(folderOf(inside[0]!.pairId), inside[0]!.rel),
      pairId: inside[0]!.pairId,
      rel: parentOf(inside[0]!.rel),
      count: inside.length,
    }),
  );

function LinkFolderRow({
  folder,
}: {
  folder: ReturnType<typeof linkFolders>[number];
}) {
  return (
    <li className={ROW}>
      <LinkIcon
        aria-hidden
        className="mx-1.5 size-4 shrink-0 text-muted-foreground"
      />
      <span className="min-w-0 flex-1 truncate text-meta" title={folder.place}>
        {folder.place}
      </span>
      <span className="shrink-0 text-label text-muted-foreground tabular-nums">
        {plural(folder.count, "link")}
      </span>
      <Button
        aria-label={`Show ${folder.place}`}
        size="icon-sm"
        variant="ghost-muted"
        onClick={() => void desktop.openFolder(folder.pairId, folder.rel)}
      >
        <FolderOpen />
      </Button>
    </li>
  );
}

type Body = {
  cantSync: Issue[];
  stopped: SyncPair[];
  links: Issue[];
  folderOf: (pairId: string) => string;
  onStop: (issue: Issue) => void;
  onSyncAgain: (pairId: string, rel: string) => void;
};

const stoppedItems = (
  pairs: SyncPair[],
  folderOf: (pairId: string) => string,
) =>
  pairs.flatMap((pair) => [
    // A server folder skip may keep a nested folder from syncing the same
    // files twice, so it has no Sync again.
    ...(pair.skipFolders ?? []).map(({ id, label }) => ({
      key: `${pair.id}:${id}`,
      pairId: pair.id,
      rel: label,
      place: placeOf("Your drive", label),
      folder: true,
    })),
    ...(pair.skipPaths ?? []).map((rel) => ({
      key: `${pair.id}:${rel}`,
      pairId: pair.id,
      rel,
      place: placeOf(folderOf(pair.id), rel),
      folder: false,
    })),
  ]);

function SyncAgain({
  item,
  onSyncAgain,
}: {
  item: ReturnType<typeof stoppedItems>[number];
  onSyncAgain: Body["onSyncAgain"];
}) {
  if (item.folder) return null;
  return (
    <Button
      aria-label={`Sync ${fileName(item.rel)} again`}
      size="xs"
      variant="ghost"
      onClick={() => onSyncAgain(item.pairId, item.rel)}
    >
      Sync again
    </Button>
  );
}

/** Two lines per file: the name, then why and where. */
function NotSyncingList({
  cantSync,
  stopped,
  links,
  folderOf,
  onStop,
  onSyncAgain,
}: Body) {
  const items = stoppedItems(stopped, folderOf);
  const folders = linkFolders(links, folderOf);
  return (
    <>
      {cantSync.length > 0 ? (
        <section>
          <SectionTitle count={cantSync.length} title="Can't sync" />
          <ul className="m-0 list-none p-0">
            {cantSync.map((issue) => (
              <li
                className={ROW}
                key={`${issue.pairId}:${issue.kind}:${issue.rel}`}
              >
                <Tile rel={issue.rel} />
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-meta font-medium">
                    {fileName(issue.rel)}
                  </span>
                  {/* The reason leads so every row's reason lines up. */}
                  <span className="flex min-w-0 gap-1.5 text-label text-muted-foreground">
                    <span
                      className="max-w-3/5 shrink-0 truncate text-warning-foreground"
                      title={issue.message}
                    >
                      {issue.message}
                    </span>
                    <span aria-hidden>·</span>
                    <span className="min-w-0 truncate">
                      {placeOf(folderOf(issue.pairId), issue.rel)}
                    </span>
                  </span>
                </span>
                <CantSyncMenu issue={issue} onStop={() => onStop(issue)} />
              </li>
            ))}
          </ul>
        </section>
      ) : null}
      {items.length > 0 ? (
        <section>
          <SectionTitle count={items.length} title="Stopped by you" />
          <ul className="m-0 list-none p-0">
            {items.map((item) => (
              <li className={ROW} key={item.key}>
                <Tile folder={item.folder} rel={item.rel} />
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-meta font-medium">
                    {fileName(item.rel)}
                  </span>
                  <span className="block truncate text-label text-muted-foreground">
                    {item.place}
                  </span>
                </span>
                <SyncAgain item={item} onSyncAgain={onSyncAgain} />
              </li>
            ))}
          </ul>
        </section>
      ) : null}
      {links.length > 0 ? (
        <Collapsible render={<section />}>
          <h3 className="m-0 px-5 pt-3 pb-1 text-label font-medium text-muted-foreground">
            <CollapsibleTrigger className="group flex cursor-pointer items-center gap-2 border-0 bg-transparent p-0 text-start font-[inherit] tracking-[inherit] text-[inherit] hover:text-foreground focus-visible:text-foreground focus-visible:outline-none">
              Links
              <span className="font-normal tabular-nums">
                {links.length.toLocaleString()}
              </span>
              <span className="font-normal">
                in {plural(folders.length, "folder")}
              </span>
              <ChevronRight
                aria-hidden
                className="size-3.5 transition-transform group-data-panel-open:rotate-90"
              />
            </CollapsibleTrigger>
          </h3>
          <CollapsiblePanel>
            <ul className="m-0 list-none p-0">
              {folders.map((folder) => (
                <LinkFolderRow folder={folder} key={folder.key} />
              ))}
            </ul>
          </CollapsiblePanel>
        </Collapsible>
      ) : null}
    </>
  );
}

/**
 * Everything sync leaves alone, for one folder or all of them: files it
 * can't sync, files and folders the person stopped, and links.
 */
export function NotSyncingDialog({
  state,
  pairId,
  onClose,
}: {
  state: AppState;
  pairId: string | null;
  onClose: () => void;
}) {
  const folderOf = (id: string) => folderName(state, id);
  const [error, setError] = useState<string | null>(null);
  const stopSync = useStopSync(state.settings.confirmStopSync);
  const { cantSync, stopped, links } = notSyncing(state, pairId);
  const label = state.settings.pairs.find(
    (pair) => pair.id === pairId,
  )?.remoteLabel;
  const syncAgain = async (id: string, rel: string) =>
    setError(
      await desktop
        .editPair(id, { syncPath: rel })
        .then((result) => result.error, why),
    );
  const body: Body = {
    cantSync,
    stopped,
    links,
    folderOf,
    onStop: (issue) => stopSync.request(issue),
    onSyncAgain: (id, rel) => void syncAgain(id, rel),
  };
  const empty =
    cantSync.length +
      stopped.reduce((sum, pair) => sum + stopCount(pair), 0) +
      links.length ===
    0;
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogPopup className="sm:max-w-120">
        <DialogHeader>
          <DialogTitle>
            {label ? `Not syncing in ${label}` : "Not syncing"}
          </DialogTitle>
        </DialogHeader>
        <DialogPanel className="px-1 pb-2">
          <NotSyncingList {...body} />
          {empty ? (
            <p className="m-0 px-6 py-6 text-center text-body text-muted-foreground">
              Everything here syncs.
            </p>
          ) : null}
          {error ? (
            <Alert className="mt-3" variant="error">
              <AlertDescription>{error}</AlertDescription>
            </Alert>
          ) : null}
        </DialogPanel>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            Done
          </Button>
        </DialogFooter>
        {stopSync.dialog}
      </DialogPopup>
    </Dialog>
  );
}

/** One line for every file that can't sync and every link left out, styled like the cards below it. */
function NotSyncingBanner({
  files,
  links,
  onReview,
  onHide,
}: {
  files: number;
  links: number;
  onReview: () => void;
  onHide: () => void;
}) {
  const skipped = links ? `${plural(links, "link")} skipped` : null;
  const look = files
    ? {
        Icon: TriangleAlert,
        box: "bg-warning/8",
        icon: "text-warning-foreground",
      }
    : { Icon: LinkIcon, box: "bg-foreground/4", icon: "text-muted-foreground" };
  return (
    <li
      className={`mx-3 mb-2 flex items-center gap-2.5 rounded-xl px-4 py-2.5 ${look.box}`}
    >
      <look.Icon aria-hidden className={`size-4 shrink-0 ${look.icon}`} />
      <p className="m-0 min-w-0 flex-1 truncate text-body font-medium">
        {files ? `${plural(files, "file")} can't sync` : skipped}
        {files && skipped ? (
          <span className="font-normal text-muted-foreground">
            {" "}
            · {skipped}
          </span>
        ) : null}
      </p>
      <Button size="xs" variant="outline" onClick={onReview}>
        Review
      </Button>
      {/* Files that can't sync need the person, so only a links-only bar hides. */}
      {files ? null : (
        <Button
          aria-label="Hide skipped links"
          size="icon-xs"
          variant="ghost-muted"
          onClick={onHide}
        >
          <X />
        </Button>
      )}
    </li>
  );
}

function ConflictRow({ conflict }: { conflict: Conflict }) {
  return (
    <li className="mx-3 mb-2 grid gap-2 rounded-xl bg-warning/8 px-4 py-3">
      <div className="flex gap-2.5">
        <CircleAlert
          aria-hidden
          className="mt-0.5 size-4 shrink-0 text-warning-foreground"
        />
        <div className="min-w-0">
          <p className="m-0 truncate text-body font-medium">
            {fileName(conflict.rel)}
          </p>
          <p className="m-0 text-meta text-muted-foreground">
            Changed here and on the server. Both versions were kept.
          </p>
        </div>
      </div>
      <div className="flex flex-wrap gap-2 ps-6.5">
        <Button
          size="xs"
          variant="outline"
          onClick={() =>
            void desktop.resolveConflict(conflict.id, "keep-server")
          }
        >
          Keep server version
        </Button>
        <Button
          size="xs"
          variant="outline"
          onClick={() => void desktop.resolveConflict(conflict.id, "keep-mine")}
        >
          Keep mine
        </Button>
        <Button
          size="xs"
          variant="ghost"
          onClick={() =>
            void desktop.openFolder(conflict.pairId, conflict.copyRel)
          }
        >
          Show both
        </Button>
      </div>
    </li>
  );
}

function UpdateNotice({ state }: { state: AppState }) {
  if (!state.update?.ready) return null;
  return (
    <div className="flex items-center gap-2 border-b border-border px-5 py-3">
      <p className="m-0 flex-1 text-body">
        Version {state.update.version} is ready.
      </p>
      <Button size="xs" onClick={() => void desktop.installUpdate()}>
        {state.update.manual ? "Download" : "Restart to update"}
      </Button>
    </div>
  );
}

/** The headline's icon, colour and second line for the current state. */
// One look per engine state.
// fallow-ignore-next-line complexity
const headline = (state: AppState) => {
  const status = state.status;
  const attention =
    (status?.conflicts.length ?? 0) + (status?.issues.length ?? 0);
  if (status?.state === "paused") {
    const until = state.settings.pausedUntil;
    return {
      Icon: Pause,
      color: "var(--muted-foreground)",
      title: "Syncing is paused",
      detail: until
        ? `Until ${new Date(until).toLocaleString([], { dateStyle: "medium", timeStyle: "short" })}`
        : "Until you resume",
    };
  }
  if (status?.state === "offline") {
    return {
      Icon: WifiOff,
      color: "var(--muted-foreground)",
      title: "Can't reach the server",
      detail: "Syncing continues when it's back.",
    };
  }
  if (status?.state === "problem") {
    return {
      Icon: TriangleAlert,
      color: "var(--warning)",
      title: statusLine(state),
      detail: "Trying again soon.",
    };
  }
  if (status?.state === "syncing" || status?.state === "starting") {
    return {
      Icon: ActivityIcon,
      color: "var(--primary)",
      title: statusLine(state),
      detail: syncDetail(status),
    };
  }
  if (attention) {
    return {
      Icon: TriangleAlert,
      color: "var(--warning)",
      title: statusLine(state),
      detail: "Everything else is up to date.",
    };
  }
  return {
    Icon: Check,
    color: "var(--success)",
    title: "Everything is up to date",
    detail: plural(status?.fileCount ?? 0, "file"),
  };
};

/** What is happening, and what needs you. */
// Optional status fields; each read is one branch.
// fallow-ignore-next-line complexity
export function ActivityPage({
  state,
  onNavigate,
  onCustomPause,
}: {
  state: AppState;
  onNavigate: (page: Page) => void;
  onCustomPause: () => void;
}) {
  const conflicts = state.status?.conflicts ?? [];
  const issues = state.status?.issues ?? [];
  const cards = issues.filter(needsCard);
  const links = state.status?.links.length ?? 0;
  // shortcut: compares counts, so swapping links for as many new ones stays hidden; keep each link's path if that matters.
  const shownLinks = links > state.settings.hiddenLinks ? links : 0;
  const activity = state.status?.activity ?? [];
  const running = activity.filter((each) => each.state === "active");
  const recent = activity.filter((each) => each.state !== "active");
  const waiting = Math.max(
    0,
    (state.status?.pendingFiles ?? 0) - running.length,
  );
  const moved = state.status?.movedBytes ?? 0;
  const total = moved + (state.status?.pendingBytes ?? 0);
  const { Icon, color, title, detail } = headline(state);
  const uploadSpeed = state.status?.uploadSpeed;
  const uploadEta =
    uploadSpeed == null
      ? ""
      : uploadTimeLeft(state.status?.uploadRemainingBytes ?? 0, uploadSpeed);
  const folderOf = (pairId: string) => folderName(state, pairId);
  const stopSync = useStopSync(state.settings.confirmStopSync);
  const [showWaiting, setShowWaiting] = useState(false);
  const [reviewing, setReviewing] = useState(false);
  const group =
    "m-0 px-5 pt-3.5 pb-1.5 text-label font-medium text-muted-foreground";

  return (
    <>
      <header className="flex items-center gap-3.5 px-5 pt-4.5 pb-4 max-sm:flex-wrap">
        <span
          className="grid size-10.5 shrink-0 place-items-center rounded-xl"
          style={{
            color,
            background: `color-mix(in oklab, ${color} 15%, transparent)`,
          }}
        >
          <Icon aria-hidden className="size-5" />
        </span>
        <div className="min-w-0 flex-1">
          <h1
            className="m-0 font-heading text-headline font-medium"
            role="status"
          >
            {title}
          </h1>
          {detail ? (
            <p className="m-0 mt-0.5 text-meta text-muted-foreground">
              {detail}
            </p>
          ) : null}
        </div>
        {/* Stacked on narrow windows, or the buttons squeeze the title. */}
        <div className="flex shrink-0 items-center gap-2 max-sm:w-full max-sm:justify-end">
          {uploadSpeed != null ? (
            <span className="min-w-0 text-meta text-muted-foreground max-sm:mr-auto sm:text-end">
              {formatBytes(uploadSpeed)}/s{uploadEta ? ` · ${uploadEta}` : ""}
            </span>
          ) : null}
          {state.status?.state === "problem" ? (
            <Button
              variant="outline"
              onClick={() => void desktop.openSyncLog()}
            >
              Open log
            </Button>
          ) : null}
          <PauseButton
            paused={state.status?.state === "paused"}
            onCustom={onCustomPause}
          />
        </div>
      </header>
      <div className="h-0.5 shrink-0 bg-border">
        {total > 0 ? (
          <div
            className="h-full bg-primary"
            style={{ width: `${(moved / total) * 100}%` }}
          />
        ) : null}
      </div>
      <div className="min-h-0 flex-1 scrollbar-thin overflow-y-auto pb-3">
        <UpdateNotice state={state} />
        {issues.length + shownLinks + conflicts.length > 0 ? (
          <ul aria-label="Needs you" className="m-0 list-none p-0 pt-3">
            {issues.length > cards.length || shownLinks > 0 ? (
              <NotSyncingBanner
                files={issues.length - cards.length}
                links={shownLinks}
                onReview={() => setReviewing(true)}
                onHide={() => {
                  void desktop.updateSettings({ hiddenLinks: links });
                  toastManager.add({
                    title: "Skipped links hidden",
                    description: "Still listed in Folders.",
                    actionProps: {
                      children: "Open Folders",
                      onClick: () => onNavigate("folders"),
                    },
                  });
                }}
              />
            ) : null}
            {conflicts.map((conflict) => (
              <ConflictRow conflict={conflict} key={conflict.id} />
            ))}
            {cards.map((issue) => (
              <IssueRow
                folder={folderOf(issue.pairId)}
                issue={issue}
                key={`${issue.pairId}:${issue.kind}:${issue.rel}`}
                onNavigate={onNavigate}
              />
            ))}
          </ul>
        ) : null}
        {running.length + waiting > 0 ? (
          <section>
            <h2 className={group}>Now</h2>
            <ul className="m-0 list-none p-0">
              {running.map((each) => (
                <ActivityRow
                  activity={each}
                  folder={folderOf(each.pairId)}
                  key={`${each.pairId}:${each.rel}`}
                  onStop={() => stopSync.request(each)}
                />
              ))}
              {waiting > 0 ? (
                <li>
                  <button
                    className="flex w-full cursor-pointer items-center gap-3 border-0 bg-transparent px-5 py-2 text-start text-meta text-muted-foreground hover:bg-hover focus-visible:bg-hover focus-visible:outline-none"
                    type="button"
                    onClick={() => setShowWaiting(true)}
                  >
                    <span className="grid size-8.5 shrink-0 place-items-center rounded-[0.625rem] bg-hover">
                      <Clock aria-hidden className="size-4.25" />
                    </span>
                    <span className="flex-1">
                      {waiting.toLocaleString()} more file
                      {waiting === 1 ? "" : "s"} waiting
                    </span>
                    <ChevronRight aria-hidden className="size-4 shrink-0" />
                  </button>
                </li>
              ) : null}
            </ul>
          </section>
        ) : null}
        {recent.length > 0 ? (
          <section>
            <h2 className={group}>Recent</h2>
            <ul className="m-0 list-none p-0">
              {recent.map((each) => (
                <ActivityRow
                  activity={each}
                  folder={folderOf(each.pairId)}
                  key={`${each.pairId}:${each.rel}`}
                  onStop={() => stopSync.request(each)}
                  paused={state.status?.state === "paused"}
                />
              ))}
            </ul>
          </section>
        ) : running.length + waiting === 0 ? (
          <p className="m-0 px-5 py-8 text-center text-body text-muted-foreground">
            Files you change show up here while they sync.
          </p>
        ) : null}
      </div>
      {stopSync.dialog}
      {reviewing ? (
        <NotSyncingDialog
          pairId={null}
          state={state}
          onClose={() => setReviewing(false)}
        />
      ) : null}
      {showWaiting ? (
        <WaitingDialog
          count={waiting}
          folderOf={folderOf}
          state={state}
          onClose={() => setShowWaiting(false)}
        />
      ) : null}
    </>
  );
}
