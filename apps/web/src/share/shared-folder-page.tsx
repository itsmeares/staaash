import { useEffect, useRef } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useLocation, useNavigate } from "@tanstack/react-router";
import { ChevronRight, Download } from "lucide-react";
import { canHaveThumbnail, isGcodeFile } from "@staaash/config/media-types";

import { AppLink } from "@/components/app-link";
import {
  FileList,
  type FileListColumn,
  type FileListItem,
} from "@/components/file-list/file-list";
import {
  MediaViewer,
  type ViewerFile,
} from "@/components/file-list/media-viewer";
import { buildItemActions } from "@/components/file-list/item-actions";
import { useListSelection } from "@/components/file-list/use-list-selection";
import { useViewMode } from "@/components/file-list/use-view-mode";
import { useTime } from "@/components/time-provider";
import { ViewToggle } from "@/components/view-toggle";
import { appPath } from "@/lib/app-path";
import { formatBytes } from "@/lib/format-bytes";
import type { Plain } from "@/lib/plain";
import { formatRelativeTime } from "@/lib/time";
import type { PublicShareView } from "@/server/sharing/public-view";
import { useCoarsePointer } from "@/src/workspace/use-coarse-pointer";
import { Button } from "@staaash/ui/components/button";
import { Empty, EmptyHeader, EmptyTitle } from "@staaash/ui/components/empty";

import { AddFilesButton, DropArea, DropCurtain, LinkNote } from "./add-files";
import { SendingCard, sendingCells } from "./sending";
import { PanelShell } from "./share-shell";
import { useSender, type Sender, type SentFile } from "./use-sender";

type SharedFolder = Extract<Plain<PublicShareView>, { kind: "folder" }>;
type SharedFile = SharedFolder["listing"]["files"][number];
type Item = FileListItem & { modifiedAt: string; sizeBytes?: number };

const some = (count: number, one: string) =>
  count ? [`${count} ${count === 1 ? one : `${one}s`}`] : [];

/** Why the browser gets nothing to show for this file, if it doesn't. */
const heldBack = (file: SharedFile, downloadsOff: boolean) => {
  if (file.viewerKind === "image" || file.viewerKind === "video") return null;
  // These read the whole file, which a link with downloads off keeps.
  const needsFile =
    file.viewerKind === "model" ||
    file.viewerKind === "office" ||
    isGcodeFile(file.name);
  if (downloadsOff && (needsFile || !file.inline))
    return "Downloads are off for this link, so this file can't be shown";
  return !file.inline &&
    (file.viewerKind === "pdf" || file.viewerKind === "audio")
    ? "This file can't be shown here"
    : null;
};

/**
 * Opens a file over the folder, as in the drive: the address becomes the
 * file's own, the folder stays where it was, and Back closes the file. Opened
 * by that address, the file closes to its folder.
 */
function useFileViewer({
  token,
  files,
  folderHref,
  startFileId,
}: {
  token: string;
  files: SharedFile[];
  folderHref: string;
  startFileId?: string;
}) {
  const navigate = useNavigate();
  const base = `/s/${encodeURIComponent(token)}/files/`;
  const maskedPath = useLocation({
    select: (location) => location.maskedLocation?.pathname ?? "",
  });
  const openId = maskedPath.startsWith(base)
    ? decodeURIComponent(maskedPath.slice(base.length))
    : (startFileId ?? null);
  const origin = useRef<DOMRect | null>(null);
  const pushed = useRef(false);

  const show = (fileId: string, replace: boolean) =>
    void (startFileId
      ? navigate({ replace, href: `${base}${fileId}` })
      : navigate({
          to: ".",
          search: true,
          replace,
          resetScroll: false,
          state: { viewerFileId: fileId },
          mask: { to: "/s/$token/files/$fileId", params: { token, fileId } },
        }));
  const cell = (id: string) =>
    document.querySelector<HTMLElement>(`[data-list-item="${CSS.escape(id)}"]`);

  return {
    index: openId ? files.findIndex((file) => file.id === openId) : -1,
    origin: origin.current,
    open: (id: string) => {
      origin.current =
        cell(id)?.querySelector("img")?.getBoundingClientRect() ?? null;
      pushed.current = true;
      show(id, false);
    },
    move: (index: number) => {
      const next = files[index];
      if (!next) return;
      origin.current = null;
      show(next.id, true);
    },
    close: () => {
      if (pushed.current) {
        pushed.current = false;
        window.history.back();
      } else void navigate({ replace: true, href: folderHref });
      if (openId) requestAnimationFrame(() => cell(openId)?.focus());
    },
  };
}

function Crumbs({
  crumbs,
}: {
  crumbs: SharedFolder["listing"]["breadcrumbs"];
}) {
  if (!crumbs.length) return null;
  return (
    <nav
      aria-label="Breadcrumb"
      className="flex flex-wrap items-center gap-1 text-meta text-muted-foreground"
    >
      {crumbs.map((crumb) => (
        <span className="flex items-center gap-1" key={crumb.id}>
          <AppLink className="hover:text-foreground" href={crumb.href}>
            {crumb.name}
          </AppLink>
          <ChevronRight aria-hidden className="size-3.5" />
        </span>
      ))}
    </nav>
  );
}

const viewerFileOf =
  (base: string) =>
  (file: SharedFile): ViewerFile => ({
    id: file.id,
    name: file.name,
    mimeType: file.mimeType,
    viewerKind: file.viewerKind!,
    contentUrl: `${base}/files/${file.id}/content?v=${file.storageRevision}`,
    thumbnailUrl: thumbnailOf(base, file),
  });

const thumbnailOf = (base: string, file: SharedFile) =>
  canHaveThumbnail(file.mimeType, file.name)
    ? `${base}/files/${file.id}/thumbnail?v=${file.storageRevision}`
    : null;

const itemsOf = (
  base: string,
  { childFolders, files }: SharedFolder["listing"],
): Item[] => [
  ...childFolders.map(({ id, name, modifiedAt }) => ({
    id,
    kind: "folder" as const,
    name,
    modifiedAt,
  })),
  ...files.map((file) => ({
    id: file.id,
    kind: "file" as const,
    name: file.name,
    mimeType: file.mimeType,
    thumbnailUrl: thumbnailOf(base, file),
    sub: formatBytes(file.sizeBytes),
    sizeBytes: file.sizeBytes,
    modifiedAt: file.modifiedAt,
  })),
];

const columnsAt = (now: Date, timeZone: string): FileListColumn<Item>[] => [
  {
    key: "size",
    label: "Size",
    width: "6rem",
    align: "end",
    render: ({ sizeBytes }) =>
      sizeBytes === undefined ? "" : formatBytes(sizeBytes),
  },
  {
    key: "modified",
    label: "Modified",
    width: "8rem",
    align: "end",
    render: ({ modifiedAt }) => formatRelativeTime(modifiedAt, now, timeZone),
  },
];

/** Files may still be on their way into a folder opened before this one. */
const destinationOf = (
  files: SentFile[],
  { id, name }: { id: string; name: string },
) => (files.every(({ into }) => into === id) ? name : undefined);

/** Shows what was sent without a reload of the page. */
function useSentFilesShown(token: string, rows: SentFile[]) {
  const queryClient = useQueryClient();
  const sent = rows.filter((row) => row.status === "sent").length;
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => {
    // The next batch takes sent files off the list, but they still need a look.
    if (!sent) return;
    clearTimeout(timer.current);
    // Small files arrive in bursts; one look at the folder covers them.
    timer.current = setTimeout(
      () => void queryClient.invalidateQueries({ queryKey: ["share", token] }),
      300,
    );
  }, [sent, queryClient, token]);
}

const archiveOf = (base: string, folderId: string) =>
  `${base}/archive?folderId=${folderId}`;

function DownloadAll({
  href,
  disabled,
  empty,
  second,
}: {
  href: string;
  disabled: boolean;
  empty: boolean;
  /** Beside Add files, which is what the link is for. */
  second: boolean;
}) {
  if (disabled)
    return (
      <span className="text-label text-muted-foreground">
        Downloads are off
      </span>
    );
  if (empty) return null;
  return (
    <Button
      render={<a href={appPath(href)} />}
      variant={second ? "outline" : "default"}
    >
      <Download aria-hidden />
      Download all
    </Button>
  );
}

/** The file open over the folder, in the drive's own viewer. */
function OpenFile({
  base,
  files,
  viewer,
  downloadsOff,
}: {
  base: string;
  files: SharedFile[];
  viewer: ReturnType<typeof useFileViewer>;
  downloadsOff: boolean;
}) {
  const file = files[viewer.index];
  if (!file) return null;
  return (
    <MediaViewer
      blocked={() => heldBack(file, downloadsOff)}
      downloadHref={
        downloadsOff ? null : (id) => `${base}/files/${id}/download`
      }
      files={files.map(viewerFileOf(base))}
      index={viewer.index}
      origin={viewer.origin}
      onClose={viewer.close}
      onIndexChange={viewer.move}
    />
  );
}

function EmptyFolder({ send }: { send: Sender["send"] | null }) {
  return send ? (
    <DropArea send={send} />
  ) : (
    <Empty className="min-h-48">
      <EmptyHeader>
        <EmptyTitle>This folder is empty</EmptyTitle>
      </EmptyHeader>
    </Empty>
  );
}

/** A shared folder, laid out like the drive. Key it by folder. */
export function SharedFolderPage({
  token,
  resolution: { share, listing },
  folderSizeBytes,
  startFileId,
}: {
  token: string;
  resolution: SharedFolder;
  folderSizeBytes: number;
  /** A file's own address was opened: it shows over its folder. */
  startFileId?: string;
}) {
  const base = `/s/${encodeURIComponent(token)}`;
  const { currentFolder, childFolders, files, breadcrumbs } = listing;
  const { upload, downloadDisabled } = share;
  const navigate = useNavigate();
  const { now, timeZone } = useTime();
  const [view, setView] = useViewMode("share", "grid");

  const sender = useSender({
    token,
    asks: upload?.senderName ?? "off",
    folderId: currentFolder.id,
    enabled: upload !== null,
  });
  useSentFilesShown(token, sender.files);

  const viewable = files.filter((file) => file.viewerKind !== null);
  const viewer = useFileViewer({
    token,
    files: viewable,
    folderHref: breadcrumbs.length > 1 ? `${base}/f/${currentFolder.id}` : base,
    startFileId,
  });

  const coarse = useCoarsePointer();
  const download = ({ id, kind }: Pick<Item, "id" | "kind">) => {
    window.location.href = appPath(
      kind === "folder" ? archiveOf(base, id) : `${base}/files/${id}/download`,
    );
  };
  const open = (id: string) => {
    if (childFolders.some((folder) => folder.id === id))
      void navigate({ href: `${base}/f/${id}` });
    else if (viewable.some((file) => file.id === id)) viewer.open(id);
    else if (!downloadDisabled) download({ id, kind: "file" });
  };
  const items = itemsOf(base, listing);
  const selection = useListSelection({
    ids: items.map((item) => item.id),
    // A visitor has nothing to do with a selection, so one click opens.
    coarse: true,
    onOpen: open,
  });
  const actionsFor = (item: Item) =>
    buildItemActions({
      name: item.name,
      kind: item.kind,
      // Without a viewer, opening a file is the same as downloading it.
      open:
        item.kind === "folder" || viewable.some((file) => file.id === item.id)
          ? () => open(item.id)
          : undefined,
      download: () => download(item),
    });
  const sending = sendingCells({
    uploads: sender.uploads,
    files: sender.files,
    folderId: currentFolder.id,
    listedNames: new Set(items.map((item) => item.name)),
    view,
  });

  return (
    <PanelShell
      above={<Crumbs crumbs={breadcrumbs.slice(0, -1)} />}
      actions={
        <>
          <ViewToggle
            className="max-sm:order-last max-sm:ms-auto"
            value={view}
            onValueChange={setView}
          />
          <DownloadAll
            disabled={downloadDisabled}
            href={archiveOf(base, currentFolder.id)}
            empty={items.length === 0}
            second={upload !== null}
          />
          {upload ? <AddFilesButton send={sender.send} /> : null}
        </>
      }
      expiresAt={share.expiresAt}
      meta={[
        ...some(childFolders.length, "folder"),
        ...some(files.length, "file"),
        formatBytes(folderSizeBytes),
      ].join(", ")}
      note={<LinkNote>{upload?.note ?? null}</LinkNote>}
      transfers={
        <SendingCard
          destination={destinationOf(sender.files, currentFolder)}
          files={sender.files}
          uploads={sender.uploads}
        />
      }
      title={currentFolder.name}
    >
      <div className="max-w-sm empty:hidden">{sender.nameField}</div>
      {items.length || sending.length ? (
        <FileList
          className="**:data-list-head:bg-transparent [&_[role=row]]:cursor-pointer"
          coarse={coarse}
          columns={columnsAt(now, timeZone)}
          getActions={downloadDisabled ? undefined : actionsFor}
          items={items}
          label="Shared folder contents"
          leading={sending}
          selectable={false}
          // Press and hold must not start a selection: the next tap would
          // add to it instead of opening.
          selection={{
            ...selection,
            itemProps: (id, options) => ({
              ...selection.itemProps(id, options),
              onPointerDown: () => {},
            }),
          }}
          view={view}
        />
      ) : (
        <EmptyFolder send={upload ? sender.send : null} />
      )}
      <OpenFile
        base={base}
        downloadsOff={downloadDisabled}
        files={viewable}
        viewer={viewer}
      />
      <DropCurtain dragging={sender.dragging} />
    </PanelShell>
  );
}
