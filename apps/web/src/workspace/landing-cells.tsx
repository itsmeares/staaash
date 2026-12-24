import { Link } from "@tanstack/react-router";
import { CircleAlert } from "lucide-react";
import { useMemo, type ReactNode } from "react";

import { ItemIcon } from "@/components/file-list/file-list";
import { MiddleName } from "@/components/file-list/middle-name";
import {
  countFiles,
  summarize,
  type TransferFile,
} from "@/lib/transfers/transfer-list";
import { cn } from "@staaash/ui/utils";

import { useUploads, type Upload } from "./transfer-context";
import { bytesNote, sentPercent } from "./transfer-rows";
import { ProgressRing, UploadThumb } from "./upload-thumb";

type View = "list" | "grid";

type Landing = {
  /** New folders that arrive with files in them, by id. */
  folders: string[];
  files: string[];
  /** What the folder's own list leaves out, because a cell shows it. */
  hiddenIds: string[];
};

/**
 * What is on its way into a folder. Everything in a batch keeps its place
 * from the start until the batch is over, so nothing moves when a file lands.
 */
// New folders, new files and replaced files each land differently.
// fallow-ignore-next-line complexity
const landingIn = (uploads: Upload[], folderId: string): Landing => {
  const files: string[] = [];
  const folders = new Set<string>();
  const hiddenIds: string[] = [];
  for (const upload of uploads) {
    if (upload.landed) continue;
    if (upload.name.includes("/")) {
      if (upload.folderUploadRootId === folderId && upload.newFolderId) {
        folders.add(upload.newFolderId);
      }
      // A replaced file stays where the list has it.
    } else if (upload.folderId === folderId && !upload.replace) {
      files.push(upload.key);
      if (upload.fileId) hiddenIds.push(upload.fileId);
    }
  }
  return {
    folders: [...folders],
    files,
    hiddenIds: [...hiddenIds, ...folders],
  };
};

const sameItems = <T,>(a: T[], b: T[]) =>
  a.length === b.length && a.every((item, index) => item === b[index]);

/** Everything on its way into the open folder, as cells of its list. */
export function useLanding(folderId: string, view: View) {
  const folders = useUploads(
    (uploads) => landingIn(uploads, folderId).folders,
    sameItems,
  );
  const files = useUploads(
    (uploads) => landingIn(uploads, folderId).files,
    sameItems,
  );
  const hidden = useUploads(
    (uploads) => landingIn(uploads, folderId).hiddenIds,
    sameItems,
  );
  // Thousands of cells, so they are only made again when the files change.
  const cells = useMemo(
    () => [
      ...folders.map((id) => <FolderCell folderId={id} key={id} view={view} />),
      ...files.map((key) => <FileCell key={key} uploadKey={key} view={view} />),
    ],
    [folders, files, view],
  );
  return { cells, hiddenIds: useMemo(() => new Set(hidden), [hidden]) };
}

const cellClass = {
  grid: "grid min-w-0 content-start gap-1.5 rounded-lg p-1.5",
  list: "flex min-h-11 items-center gap-2.5 rounded-lg px-1.5 py-1 text-body",
};

function Mark({ ring }: { ring: number | "failed" }) {
  return ring === "failed" ? (
    <CircleAlert
      aria-hidden
      className="size-5 shrink-0 text-destructive-foreground"
    />
  ) : (
    <ProgressRing value={ring} />
  );
}

function GridCell({
  picture,
  ring,
  icon,
  name,
  note,
}: {
  picture: ReactNode;
  /** How far it is, or that it failed. */
  ring: number | "failed" | null;
  icon: ReactNode;
  name: string;
  note: string;
}) {
  return (
    <>
      <span className="relative block">
        {picture}
        {ring === null ? null : (
          <span className="absolute inset-0 grid place-items-center">
            <span className="dark grid size-10 place-items-center rounded-full bg-black/65 [&_svg]:size-6">
              <Mark ring={ring} />
            </span>
          </span>
        )}
      </span>
      <span className="flex min-w-0 items-start gap-2 px-1 text-body">
        <span className="flex h-lh shrink-0 items-center">{icon}</span>
        <MiddleName
          className="min-w-0 flex-1 font-medium"
          lines={3}
          name={name}
        />
      </span>
      <span className="pr-1 pl-8 text-label text-muted-foreground tabular-nums">
        {note}
      </span>
    </>
  );
}

const itemOf = (upload: TransferFile) => ({
  kind: "file" as const,
  mimeType: upload.file.type,
  name: upload.name,
});

/**
 * One file on its way into the open folder. It reads its own progress, so the
 * folder around it does not draw again on every tick.
 */
// Every state of the file, in a list and in a grid.
// fallow-ignore-next-line complexity
function FileCell({ uploadKey, view }: { uploadKey: string; view: View }) {
  const upload = useUploads((uploads) =>
    uploads.find((candidate) => candidate.key === uploadKey),
  );
  if (!upload) return null;
  const { status, fileId, file, name } = upload;
  const sent = status === "sent";
  const ring =
    status === "sending"
      ? sentPercent(upload)
      : status === "failed"
        ? "failed"
        : null;
  const note =
    status === "waiting"
      ? "Waiting"
      : status === "failed"
        ? "Didn't upload"
        : bytesNote(upload);
  const inside =
    view === "grid" ? (
      <GridCell
        icon={
          <ItemIcon className="size-5 [&_svg]:size-4" item={itemOf(upload)} />
        }
        name={name}
        note={note}
        picture={
          <UploadThumb
            className={cn(
              "aspect-4/3 w-full rounded-lg",
              !sent && "opacity-35",
            )}
            file={file}
          />
        }
        ring={ring}
      />
    ) : (
      <>
        <UploadThumb
          className={cn("size-7 rounded-md", !sent && "opacity-35")}
          file={file}
        />
        <MiddleName className="min-w-0 flex-1 font-medium" name={name} />
        <span className="shrink-0 text-meta text-muted-foreground tabular-nums">
          {note}
        </span>
        {ring === null ? null : <Mark ring={ring} />}
      </>
    );
  return sent && fileId ? (
    <Link
      className={cn(
        cellClass[view],
        "text-foreground outline-none hover:bg-hover focus-visible:ring-2 focus-visible:ring-ring",
      )}
      params={{ fileId }}
      to="/files/view/$fileId"
    >
      {inside}
    </Link>
  ) : (
    <div aria-busy={status !== "failed"} className={cellClass[view]}>
      {inside}
    </div>
  );
}

/** A dropped folder is one item, with one ring for everything in it. */
function FolderCell({ folderId, view }: { folderId: string; view: View }) {
  const uploads = useUploads(
    (all) => all.filter((upload) => upload.newFolderId === folderId),
    sameItems,
  );
  if (uploads.length === 0) return null;
  const { busy, percent, sent } = summarize(uploads);
  const name = uploads[0]!.name.split("/")[0]!;
  const item = { kind: "folder" as const, mimeType: null, name };
  const note = busy
    ? `${sent.length.toLocaleString("en")} of ${countFiles(uploads.length)}`
    : countFiles(sent.length);
  const ring = busy ? percent : null;
  return (
    <Link
      aria-busy={busy}
      className={cn(
        cellClass[view],
        "text-foreground outline-none hover:bg-hover focus-visible:ring-2 focus-visible:ring-ring",
      )}
      params={{ folderId }}
      to="/files/f/$folderId"
    >
      {view === "grid" ? (
        <GridCell
          icon={<ItemIcon className="size-5 [&_svg]:size-4" item={item} />}
          name={name}
          note={note}
          picture={
            <span className="block aspect-4/3 w-full rounded-lg bg-muted" />
          }
          ring={ring}
        />
      ) : (
        <>
          <ItemIcon className="size-7" item={item} />
          <MiddleName className="min-w-0 flex-1 font-medium" name={name} />
          <span className="shrink-0 text-meta text-muted-foreground tabular-nums">
            {note}
          </span>
          {ring === null ? null : <ProgressRing value={ring} />}
        </>
      )}
    </Link>
  );
}
