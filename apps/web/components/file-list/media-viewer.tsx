import { appPath } from "@/lib/app-path";
import {
  ChevronLeft,
  ChevronRight,
  Download,
  ExternalLink,
  MonitorUp,
  Pencil,
  X,
} from "lucide-react";
import {
  lazy,
  Suspense,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import {
  isGcodeFile,
  needsPhotoPreview,
  type ViewerKind,
} from "@staaash/config/media-types";

import { prefersReducedMotion } from "@/lib/theme";
import { useFileChanged } from "@/lib/use-file-changed";
import { useRefresh } from "@/lib/use-refresh";
import { OfficeViewer } from "@/src/office-viewer";
import { TextFileViewer } from "@/src/text-file-viewer";
import type { SavedFile } from "@/src/text-requests";
import { holdLiveRefresh } from "@/src/workspace/live-refresh";
import { Button } from "@staaash/ui/components/button";
import { cn } from "@staaash/ui/utils";

import { AudioPlayer } from "./audio-player";
import { FileChangedNotice } from "./file-changed-notice";
import { fadeOutOnceGone } from "./leaving";
import { PlayableVideo } from "./playable-video";
import { ViewerFilmstrip } from "./viewer-filmstrip";
import { MiddleName } from "./middle-name";
import { minimizeSong } from "./now-playing";
import { useViewerGestures } from "./use-viewer-gestures";
import {
  isPreviewComing,
  PreparingPhoto,
  usePreviewStatus,
  ViewerNotice,
} from "./viewer-status";

// Only 3D files pay for the 3D engine.
const ModelViewer = lazy(() => import("@/src/model-viewer"));
const GcodeViewer = lazy(() => import("@/src/gcode-viewer"));

/** A button in the phone viewer's bottom bar. */
type ViewerAction = {
  label: string;
  icon: ReactNode;
  onClick: () => void;
  destructive?: boolean;
};

/** Phones: dots for where you are in the set, then the actions. */
function PhoneViewerBar({
  actions,
  className,
  count,
  index,
}: {
  actions?: ViewerAction[];
  className: string;
  count: number;
  index: number;
}) {
  return (
    <div
      className={cn(
        // The bar sits on the black viewer in both themes.
        "dark grid shrink-0 gap-3 pb-[max(12px,env(safe-area-inset-bottom))] sm:hidden",
        className,
      )}
    >
      {count > 1 && count <= 15 ? (
        <div aria-hidden className="flex justify-center gap-1.5">
          {Array.from({ length: count }, (_, at) => (
            <span
              className={cn(
                "size-1.5 rounded-full bg-white/40",
                at === index && "bg-white",
              )}
              key={at}
            />
          ))}
        </div>
      ) : null}
      {actions ? (
        <div className="grid auto-cols-fr grid-flow-col">
          {actions.map((action) => (
            <button
              className={cn(
                "grid cursor-pointer justify-items-center gap-1 text-tab text-white outline-none focus-visible:ring-2 focus-visible:ring-white [&_svg]:size-5",
                action.destructive && "text-destructive-foreground",
              )}
              key={action.label}
              type="button"
              onClick={action.onClick}
            >
              {action.icon}
              {action.label}
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}

export type ViewerFile = {
  id: string;
  name: string;
  mimeType: string;
  viewerKind: ViewerKind;
  contentUrl: string;
  /** The person's own files only: what the open file is checked against. */
  storageRevision?: number;
  thumbnailUrl?: string | null;
  /** The person's own files only, for editing. */
  folderId?: string | null;
  locked?: boolean;
};

// A control inside the viewer, like the text find field, already used the
// key, or arrow keys are moving through text or a slider rather than to the
// next file.
const keyUsedInside = (event: KeyboardEvent) =>
  event.defaultPrevented ||
  (event.key !== "Escape" &&
    event.target instanceof Element &&
    event.target.closest("[data-text-viewer], input") !== null);

/** A file's other addresses sit beside /content, which may carry ?v= or #t=. */
const beside = (contentUrl: string, name: string) =>
  contentUrl.replace(/\/content(?:[?#].*)?$/, `/${name}`);

const noSubscription = () => () => {};

/**
 * Full-screen viewer for one file in a set: arrows and the filmstrip move
 * through the set, Esc closes. When `origin` is the clicked thumbnail, an
 * image grows out of it.
 */
// Image, video, audio and unsupported files, plus the filmstrip and zoom.
// fallow-ignore-next-line complexity
export function MediaViewer({
  files,
  index,
  onIndexChange,
  onClose,
  origin,
  downloadHref = (id) => `/api/files/files/${id}/download`,
  actions,
  navigation,
  hasMore = false,
  loadMore,
  edit,
  openOnComputer,
  blocked,
  miniPlayer = false,
  panel,
  caption,
}: {
  /** Shown beside the file, or under it on phones, in the filmstrip's place. */
  panel?: ReactNode;
  /** Instead of "3 of 15". */
  caption?: string;
  /** The page behind has a mini player, where a song can go on. */
  miniPlayer?: boolean;
  /** Why this file can't be shown, on a link that holds something back. */
  blocked?: (file: ViewerFile) => string | null;
  /** The person's own files: text files can be edited and saved. */
  edit?: {
    /** Opens this file straight in the editor. */
    startFileId?: string | null;
    onSaved: (file: SavedFile) => void;
  };
  navigation?: {
    position: number;
    total: number;
    start: number;
    load: (offset: number) => Promise<ViewerFile[]>;
    onNavigate: (index: number) => void;
  };
  hasMore?: boolean;
  loadMore?: () => Promise<unknown>;
  files: ViewerFile[];
  index: number;
  onIndexChange: (index: number) => void;
  onClose: () => void;
  origin?: DOMRect | null;
  downloadHref?: ((id: string) => string) | null;
  /** Phones show these along the bottom: Share, Download, Details, Trash. */
  actions?: (file: ViewerFile) => ViewerAction[];
  /** How to open this file in Staaash Desktop, when it can be. */
  openOnComputer?: (file: ViewerFile) => (() => void) | undefined;
}) {
  const file = files[index];
  const openInApp = openOnComputer?.(file);
  const position = navigation?.position ?? index;
  const count = navigation?.total ?? files.length;
  const navigate = navigation?.onNavigate ?? onIndexChange;
  const canNext = position < count - 1 || hasMore;

  // A tap on the photo hides the controls, another brings them back.
  const [chrome, setChrome] = useState(true);
  // A PDF opened in the office editor from Edit, and a copy "Edit as" made.
  const [editingPdf, setEditingPdf] = useState<string | null>(null);
  const [officeCopy, setOfficeCopy] = useState<ViewerFile | null>(null);
  const gestures = useViewerGestures({
    onNext: () => canNext && navigate(position + 1),
    onPrevious: () => position > 0 && navigate(position - 1),
    onClose,
    onTap: () => {
      if (file?.viewerKind === "image") setChrome((shown) => !shown);
    },
  });
  const { reset } = gestures;
  useEffect(() => reset(), [file?.id, reset]);
  const hideable = cn(
    "transition-opacity duration-150 motion-reduce:transition-none",
    // Only a photo's tap brings them back.
    !chrome && file?.viewerKind === "image" && "pointer-events-none opacity-0",
  );
  const closeRef = useRef<HTMLButtonElement>(null);
  const grownFrom = useRef<string | null>(null);

  // A RAW, HEIC or TIFF photo shows the JPEG the worker saves. Asking for it
  // queues it when it is missing, so its status is watched once that first
  // try fails, and the photo loads again when it is ready.
  const fileId = file?.id ?? "";
  const needsPreview = file?.viewerKind === "image" && needsPhotoPreview(file);
  const [failed, setFailed] = useState<string | null>(null);
  // Coming back to a file tries it again, in case the failure was the network.
  // Reset while rendering, so the new file's own load error is never lost.
  const [shownId, setShownId] = useState(fileId);
  if (shownId !== fileId) {
    setShownId(fileId);
    setFailed(null);
  }
  const firstTryFailed = failed === `${fileId}:first`;
  const status = usePreviewStatus(
    beside(file?.contentUrl ?? "", "derivative"),
    needsPreview && failed?.startsWith(`${fileId}:`) === true,
  );
  const attempt = needsPreview && status === "ready" ? "ready" : "first";
  const loadFailed = failed === `${fileId}:${attempt}`;
  const fail = () => setFailed(`${fileId}:${attempt}`);
  // The viewer lives in <body>, which a page link renders without at first.
  const inBrowser = useSyncExternalStore(
    noSubscription,
    () => true,
    () => false,
  );

  // The page behind keeps its rows until the viewer closes; see holdLiveRefresh.
  useEffect(() => holdLiveRefresh(), []);
  const refresh = useRefresh();
  // Text files check themselves, against the text on screen.
  const changed = useFileChanged({
    fileId,
    revision: file?.storageRevision ?? null,
    enabled:
      Boolean(edit) &&
      file !== undefined &&
      file.viewerKind !== "text" &&
      !isGcodeFile(file.name),
  });

  useEffect(() => {
    // A player inside takes the focus itself.
    const close = closeRef.current;
    if (!close?.closest("[role=dialog]")?.contains(document.activeElement)) {
      close?.focus();
    }
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.body.style.overflow = previousOverflow;
    };
  }, []);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (keyUsedInside(event)) return;
      if (event.key === "Escape") {
        event.preventDefault();
        onClose();
      } else if (event.key === "ArrowLeft" && position > 0) {
        navigate(position - 1);
      } else if (event.key === "ArrowRight" && canNext) {
        navigate(position + 1);
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [canNext, position, onClose, navigate]);

  const shownAt = useRef(0);
  useEffect(() => {
    shownAt.current = performance.now();
  }, [file?.id]);

  if (!file) return null;

  // FLIP: start the image at the thumbnail's box, then let it settle.
  const growFromOrigin = (image: HTMLImageElement) => {
    if (!origin || grownFrom.current || prefersReducedMotion()) return;
    grownFrom.current = file.id;
    const target = image.getBoundingClientRect();
    if (target.width === 0) return;
    image.animate(
      [
        {
          transform: `translate(${origin.left - target.left}px, ${origin.top - target.top}px) scale(${origin.width / target.width}, ${origin.height / target.height})`,
          transformOrigin: "top left",
          borderRadius: "12px",
        },
        { transform: "none", transformOrigin: "top left", borderRadius: "0" },
      ],
      { duration: 300, easing: "cubic-bezier(0.22, 1, 0.36, 1)" },
    );
  };

  const href = file.contentUrl;
  const download = downloadHref?.(file.id) ?? null;
  const reason = blocked?.(file) ?? null;
  const imageStatus =
    needsPreview && firstTryFailed && isPreviewComing(status) ? (
      <PreparingPhoto thumbnailUrl={file.thumbnailUrl} />
    ) : loadFailed ||
      (needsPreview && firstTryFailed && attempt === "first") ? (
      <ViewerNotice
        downloadHref={download}
        title={
          needsPreview
            ? "No preview for this file"
            : "This picture can't be shown here"
        }
      />
    ) : null;
  const textViewer = (
    <TextFileViewer
      contentHref={href}
      mimeType={file.mimeType}
      edit={
        edit
          ? {
              fileId: file.id,
              folderId: file.folderId ?? null,
              locked: file.locked ?? false,
              start: edit.startFileId === file.id,
              onSaved: edit.onSaved,
            }
          : undefined
      }
      name={file.name}
    />
  );
  // Locked files hide again on their own, so their songs stay here.
  const minimize =
    miniPlayer && file.viewerKind === "audio" && !file.locked
      ? () => {
          minimizeSong();
          onClose();
        }
      : undefined;
  const content =
    file.viewerKind === "image" ? (
      imageStatus ? (
        // Swipes and taps still work with the controls hidden.
        <div
          {...gestures.handlers}
          className="flex size-full items-center justify-center"
          // A press on Download stays a click, not the start of a swipe.
          onPointerDown={(event) => {
            if (!(event.target as Element).closest("a")) {
              gestures.handlers.onPointerDown(event);
            }
          }}
          style={gestures.style}
        >
          {imageStatus}
        </div>
      ) : (
        <img
          {...gestures.handlers}
          alt={file.name}
          className="max-h-full max-w-full object-contain select-none"
          draggable={false}
          key={`${href}:${attempt}`}
          onError={fail}
          onLoad={(event) => growFromOrigin(event.currentTarget)}
          src={href}
          style={gestures.style}
        />
      )
    ) : file.viewerKind === "video" ? (
      <PlayableVideo
        autoPlay
        downloadHref={download}
        gestures={gestures}
        key={href}
        src={href}
        statusUrl={beside(href, "video-copy")}
      />
    ) : file.viewerKind === "audio" ? (
      <AudioPlayer
        coverUrl={file.thumbnailUrl}
        downloadHref={download}
        // Nothing outside the page may name a song in Locked or on a link.
        id={miniPlayer && !file.locked ? file.id : null}
        key={href}
        name={file.name}
        src={href}
        onMinimize={minimize}
      />
    ) : file.viewerKind === "model" ? (
      // A replaced file gets a new address; start over on plate 1.
      <div className="size-full max-w-6xl" key={href}>
        <Suspense>
          <ModelViewer
            contentHref={href}
            name={file.name}
            onEdgeSwipe={(direction) => {
              if (direction === "next" && canNext) navigate(position + 1);
              if (direction === "previous" && position > 0) {
                navigate(position - 1);
              }
            }}
          />
        </Suspense>
      </div>
    ) : file.viewerKind === "pdf" ? (
      <embed
        className="size-full rounded-lg bg-white"
        key={href}
        src={href}
        type="application/pdf"
      />
    ) : isGcodeFile(file.name) ? (
      <Suspense key={href}>
        <GcodeViewer
          contentHref={href}
          name={file.name}
          startOnText={edit?.startFileId === file.id}
          text={textViewer}
        />
      </Suspense>
    ) : (
      // Editing side by side with a preview needs the room.
      <div className="flex size-full max-w-4xl overflow-hidden rounded-xl bg-card text-card-foreground has-data-split:max-w-7xl">
        {textViewer}
      </div>
    );

  if (!inBrowser) return null;
  const office =
    officeCopy ??
    (!reason && (file.viewerKind === "office" || editingPdf === file.id)
      ? file
      : null);
  if (office) {
    const own = edit && !office.locked;
    return createPortal(
      <OfficeViewer
        key={office.id}
        downloadHref={downloadHref ?? undefined}
        edit={own ? { onSaved: edit.onSaved } : undefined}
        file={office}
        openInApp={officeCopy ? undefined : openInApp}
        onClose={editingPdf === office.id ? () => setEditingPdf(null) : onClose}
        onOpenCopy={setOfficeCopy}
      />,
      document.body,
    );
  }
  return createPortal(
    <div
      aria-label={file.name}
      aria-modal
      data-slot="media-viewer"
      ref={fadeOutOnceGone}
      // The page stays visible behind, blurred and dimmed, so clicking it
      // reads as "back". Reduced transparency gets a plain dark dim.
      className={cn(
        "fixed inset-0 z-50 flex animate-in flex-col text-white backdrop-blur-md duration-260 fade-in motion-reduce:animate-none contrast-more:bg-black/90 contrast-more:backdrop-blur-none [@media(prefers-reduced-transparency:reduce)]:bg-black/90 [@media(prefers-reduced-transparency:reduce)]:backdrop-blur-none",
        // A song needs less of the dark than a photo does.
        file.viewerKind === "audio"
          ? "bg-black/55 dark:bg-black/40"
          : "bg-black/60",
      )}
      role="dialog"
    >
      <header
        className={cn("flex h-14 shrink-0 items-center gap-2 px-3", hideable)}
      >
        <Button
          aria-label="Close"
          ref={closeRef}
          size="icon"
          variant="media-close"
          onClick={onClose}
        >
          <X aria-hidden />
        </Button>
        <div className="grid min-w-0 flex-1 px-1">
          <MiddleName className="text-body font-medium" name={file.name} />
          {caption || count > 1 ? (
            <span className="text-label text-white/80 tabular-nums">
              {caption ?? `${position + 1} of ${count}${hasMore ? "+" : ""}`}
            </span>
          ) : null}
        </div>
        {file.viewerKind === "pdf" && edit && !file.locked ? (
          <Button
            size="sm"
            variant="media"
            onClick={() => setEditingPdf(file.id)}
          >
            <Pencil aria-hidden />
            Edit
          </Button>
        ) : null}
        {file.viewerKind === "pdf" ? (
          <Button
            render={<a href={appPath(href)} rel="noreferrer" target="_blank" />}
            size="sm"
            variant="media"
          >
            <ExternalLink aria-hidden />
            <span className="max-sm:hidden">Open in new tab</span>
          </Button>
        ) : null}
        {openInApp ? (
          <Button
            className="max-sm:hidden"
            size="sm"
            variant="media"
            onClick={openInApp}
          >
            <MonitorUp aria-hidden />
            Open on this computer
          </Button>
        ) : null}
        {downloadHref ? (
          <Button
            // Phones with actions already have Download in the bottom bar.
            className={actions ? "max-sm:hidden" : undefined}
            render={<a href={appPath(downloadHref(file.id))} />}
            size="sm"
            variant="media"
          >
            <Download aria-hidden />
            <span className="max-sm:hidden">Download</span>
          </Button>
        ) : null}
      </header>

      <div className="flex min-h-0 flex-1 max-md:flex-col">
        <div
          className="relative flex min-h-0 min-w-0 flex-1 items-center justify-center px-4 pb-4 sm:px-16"
          onClick={(event) => {
            // The second half of a double tap on a panel button that showed this
            // file, and moved away with it.
            if (panel && event.timeStamp < shownAt.current + 400) return;
            // Back to the files, with the song still playing.
            if (event.target === event.currentTarget) (minimize ?? onClose)();
          }}
        >
          {reason ? (
            <ViewerNotice
              downloadHref={download}
              pictureUrl={file.thumbnailUrl}
              title={reason}
            />
          ) : (
            content
          )}
          {changed ? (
            // On the dark viewer in both themes, solid over a photo.
            <div className="dark absolute inset-x-4 top-0 z-20 flex justify-center">
              <div className="rounded-xl bg-popover shadow-lg">
                <FileChangedNotice onAction={() => void refresh()} />
              </div>
            </div>
          ) : null}
          {position > 0 ? (
            <Button
              aria-label="Previous"
              className={cn("left-2 max-sm:hidden", hideable)}
              size="icon-lg"
              variant="media-navigation"
              onClick={() => navigate(position - 1)}
            >
              <ChevronLeft aria-hidden />
            </Button>
          ) : null}
          {canNext ? (
            <Button
              aria-label="Next"
              className={cn("right-2 max-sm:hidden", hideable)}
              size="icon-lg"
              variant="media-navigation"
              onClick={() => navigate(position + 1)}
            >
              <ChevronRight aria-hidden />
            </Button>
          ) : null}
        </div>

        {panel ? (
          <div
            data-viewer-panel
            className={cn(
              "dark flex max-h-[52%] shrink-0 flex-col rounded-2xl bg-popover p-4 text-popover-foreground max-md:mx-3 max-md:mb-3 md:mr-4 md:max-h-[calc(100%-1rem)] md:w-84 md:self-center",
              hideable,
            )}
          >
            {panel}
          </div>
        ) : null}
      </div>

      {count > 1 && !panel ? (
        <ViewerFilmstrip
          className={cn("shrink-0 px-4 pb-4 max-sm:hidden", hideable)}
          files={files}
          start={navigation?.start}
          index={position}
          total={count}
          load={navigation?.load}
          onNavigate={navigate}
          hasMore={hasMore}
          loadMore={loadMore}
        />
      ) : null}
      <PhoneViewerBar
        actions={actions?.(file)}
        className={hideable}
        count={panel ? 1 : count}
        index={position}
      />
    </div>,
    document.body,
  );
}
