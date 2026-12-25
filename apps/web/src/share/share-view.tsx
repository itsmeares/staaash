import { appPath } from "@/lib/app-path";
import { lazy, Suspense, useRef, useState, type ReactNode } from "react";
import { formatBytes } from "@/lib/format-bytes";
import { Download, ExternalLink, Maximize2 } from "lucide-react";
import { isGcodeFile, needsPhotoPreview } from "@staaash/config/media-types";

import { EntryShell } from "@/components/public/entry-shell";

import { SharedOfficeFile } from "@/src/office-viewer";
import { TextFileViewer } from "@/src/text-file-viewer";
import { AudioPlayer } from "@/components/file-list/audio-player";
import {
  MediaViewer,
  type ViewerFile,
} from "@/components/file-list/media-viewer";
import { PlayableVideo } from "@/components/file-list/playable-video";
import { ItemIcon } from "@/components/file-list/file-list";
import { Button } from "@staaash/ui/components/button";
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@staaash/ui/components/empty";
import { cn } from "@staaash/ui/utils";
import { SharePasswordForm } from "./share-password-form";
import { PanelShell, ShareShell, useInstanceName } from "./share-shell";
import { SharedFolderPage } from "./shared-folder-page";
import { UploadLinkPage } from "./upload-link-page";
import type { ShareErrorCode } from "@/server/sharing/errors";
import type {
  PublicShareView,
  toPublicFile,
  toPublicShare,
} from "@/server/sharing/public-view";
import type { Plain } from "@/lib/plain";

// Only 3D files pay for the 3D engine.
const ModelViewer = lazy(() => import("@/src/model-viewer"));
const GcodeViewer = lazy(() => import("@/src/gcode-viewer"));

type PublicFile = Plain<ReturnType<typeof toPublicFile>>;
type PublicShare = Plain<ReturnType<typeof toPublicShare>>;
type ShareError = { code: ShareErrorCode; message: string };

const shareErrorCopy: Partial<
  Record<
    ShareError["code"],
    {
      title: string;
      description: string;
    }
  >
> = {
  SHARE_ACCESS_DENIED: {
    title: "This folder isn't part of the link",
    description:
      "The link only opens the folder that was shared and what's inside it.",
  },
  SHARE_DOWNLOAD_DISABLED: {
    title: "Downloads are off",
    description:
      "You can look at what's here, but this link doesn't allow downloads.",
  },
  SHARE_STORAGE_UNAVAILABLE: {
    title: "Back in a moment",
    description:
      "The drive is finishing a storage task. Try again in a minute.",
  },
};

// Dead links all read the same, so a visitor can't tell which ones existed.
const DEAD_LINK = new Set<ShareError["code"]>([
  "SHARE_EXPIRED",
  "SHARE_INVALID",
  "SHARE_NOT_FOUND",
  "SHARE_TARGET_UNAVAILABLE",
]);

/** Before a visitor is let in, the page is the halftone, like sign-in. */
function HalftonePage({ children }: { children: ReactNode }) {
  return (
    <EntryShell instanceName={useInstanceName()}>
      <div className="grid justify-items-center gap-3 text-center [text-shadow:0_1px_12px_rgb(0_0_0/0.7)]">
        {children}
      </div>
    </EntryShell>
  );
}

function ShareErrorView({ error }: { error: ShareError }) {
  if (DEAD_LINK.has(error.code)) {
    return (
      <HalftonePage>
        <h1 className="m-0 font-heading text-[clamp(2.25rem,6vw,3rem)] leading-tight font-normal tracking-tight">
          This link doesn&apos;t work
          <br />
          any more.
        </h1>
        <p className="m-0 max-w-90 text-body text-foreground/80">
          It may have expired or been turned off. Ask the person who sent it for
          a new one.
        </p>
      </HalftonePage>
    );
  }
  const copy = shareErrorCopy[error.code] ?? {
    title: "Something went wrong",
    description: "Try again in a minute.",
  };
  return (
    <ShareShell>
      <div className="grid justify-items-center gap-2 text-center">
        <h1 className="m-0 font-heading text-headline font-semibold">
          {copy.title}
        </h1>
        <p className="m-0 text-body text-muted-foreground">
          {copy.description}
        </p>
      </div>
    </ShareShell>
  );
}

function ShareLockedView({ token }: { token: string }) {
  return (
    <HalftonePage>
      <div className="grid justify-items-center gap-3" data-share-locked>
        <h1 className="m-0 font-heading text-[clamp(2rem,5vw,2.5rem)] leading-tight font-normal tracking-tight">
          Something is waiting
          <br />
          for you.
        </h1>
        <p className="m-0 text-body text-foreground/80">
          Enter the password you were given.
        </p>
        <SharePasswordForm token={token} />
      </div>
    </HalftonePage>
  );
}

// The share page covers every viewer kind, password, expiry and download rule.
// fallow-ignore-next-line complexity
function ShareFilePage({
  contentHref,
  downloadHref,
  file,
  nativeInline: safeNativeInline,
  previewComing,
  share,
}: {
  contentHref: string;
  downloadHref?: string;
  file: PublicFile;
  /** Whether the browser may show the file itself; the server decides. */
  nativeInline: boolean;
  /** A photo whose JPEG is still being made. */
  previewComing: boolean;
  share: PublicShare;
}) {
  const canViewTextSource =
    file.viewerKind === "text" && (safeNativeInline || !share.downloadDisabled);
  // The 3D and G-code views read the file's bytes, which only a link with
  // downloads on hands out. Without them the card picture stands in.
  const printFile =
    file.viewerKind === "model"
      ? "model"
      : isGcodeFile(file.name)
        ? "gcode"
        : null;
  // A first visit can ask before the worker has drawn the picture, so a
  // missing one is asked for again for about 30 seconds.
  const [pictureTry, setPictureTry] = useState(0);
  const [pictureLoaded, setPictureLoaded] = useState(false);
  // The thumbnail route sits beside /content, which may carry ?v=.
  const picture = contentHref.replace(/\/content(?=\?|$)/, "/thumbnail");

  // One frame for every kind of file: all the room the window has left.
  const frame = "min-h-0 w-full flex-1 overflow-hidden rounded-xl";
  const viewerFile: ViewerFile = {
    id: file.id,
    name: file.name,
    mimeType: file.mimeType,
    viewerKind: file.viewerKind!,
    contentUrl: contentHref,
  };
  const section = useRef<HTMLElement>(null);
  const [full, setFull] = useState<{
    origin: DOMRect | null;
    seconds: number;
  } | null>(null);
  const expand = () => {
    const video = section.current?.querySelector("video");
    video?.pause();
    setFull({
      origin:
        section.current
          ?.querySelector("[data-photo]")
          ?.getBoundingClientRect() ?? null,
      seconds: video?.currentTime ?? 0,
    });
  };

  return (
    <PanelShell
      actions={
        <>
          {file.viewerKind === "pdf" && safeNativeInline ? (
            <Button
              render={
                <a
                  href={appPath(contentHref)}
                  rel="noreferrer"
                  target="_blank"
                />
              }
              variant="outline"
            >
              <ExternalLink aria-hidden />
              <span className="max-sm:hidden">Open in new tab</span>
              <span className="sm:hidden">Open</span>
            </Button>
          ) : null}
          {share.downloadDisabled ? (
            <span className="text-label text-muted-foreground">
              Downloads are off
            </span>
          ) : downloadHref ? (
            <Button render={<a href={appPath(downloadHref)} />}>
              <Download aria-hidden />
              Download
            </Button>
          ) : null}
        </>
      }
      expiresAt={share.expiresAt}
      meta={formatBytes(file.sizeBytes)}
      variant="file"
      title={file.name}
    >
      {printFile && !share.downloadDisabled ? (
        <section
          className={cn(
            "flex items-center justify-center bg-black p-4 text-white",
            frame,
          )}
        >
          <Suspense>
            {printFile === "model" ? (
              <ModelViewer
                contentHref={contentHref}
                key={contentHref}
                name={file.name}
              />
            ) : (
              <GcodeViewer
                contentHref={contentHref}
                name={file.name}
                text={
                  <TextFileViewer
                    contentHref={contentHref}
                    mimeType={file.mimeType}
                    name={file.name}
                  />
                }
              />
            )}
          </Suspense>
        </section>
      ) : printFile ? (
        <figure
          className={cn(
            "m-0 grid content-center justify-items-center gap-3 bg-muted p-4",
            frame,
          )}
        >
          {pictureTry <= 10 ? (
            <img
              alt={`Picture of ${file.name}`}
              className={`aspect-[3/2] w-full max-w-2xl rounded-xl border border-border object-cover${pictureLoaded ? "" : " invisible"}`}
              onError={() =>
                window.setTimeout(() => setPictureTry((n) => n + 1), 3000)
              }
              onLoad={() => setPictureLoaded(true)}
              src={
                pictureTry
                  ? `${picture}${picture.includes("?") ? "&" : "?"}try=${pictureTry}`
                  : picture
              }
            />
          ) : null}
          <figcaption className="text-center text-meta text-muted-foreground">
            {printFile === "model"
              ? "Downloads are off for this link, so the model can't be turned around in 3D."
              : "Downloads are off for this link, so the print details can't be shown."}
          </figcaption>
        </figure>
      ) : file.viewerKind === "audio" && safeNativeInline ? (
        <div
          className={cn(
            "grid place-items-center overflow-y-auto bg-black p-4 contain-paint",
            frame,
          )}
        >
          <AudioPlayer
            downloadHref={share.downloadDisabled ? null : downloadHref}
            key={contentHref}
            name={file.name}
            src={contentHref}
          />
        </div>
      ) : file.viewerKind === "pdf" && safeNativeInline ? (
        <embed
          src={contentHref}
          type="application/pdf"
          key={contentHref}
          className={cn("border border-border", frame)}
        />
      ) : file.viewerKind === "office" && !share.downloadDisabled ? (
        // The editor reads the whole file, which a link with downloads on
        // hands out anyway.
        <SharedOfficeFile
          className={frame}
          key={contentHref}
          downloadHref={downloadHref}
          file={{ ...file, viewerKind: "office", contentUrl: contentHref }}
        />
      ) : canViewTextSource ? (
        <div
          className={cn("flex flex-col border border-border bg-card", frame)}
        >
          <TextFileViewer
            key={contentHref}
            contentHref={contentHref}
            mimeType={file.mimeType}
            name={file.name}
          />
        </div>
      ) : (file.viewerKind === "image" && safeNativeInline) ||
        file.viewerKind === "video" ? (
        <section className={cn("relative bg-black", frame)} ref={section}>
          {file.viewerKind === "image" ? (
            <>
              {/* A photo of another shape sits on a blur of itself. */}
              <img
                alt=""
                aria-hidden
                src={contentHref}
                className="absolute inset-0 size-full scale-110 object-cover opacity-50 blur-2xl"
              />
              <div className="absolute inset-0 flex items-center justify-center">
                <img
                  alt={file.name}
                  src={contentHref}
                  data-photo
                  className="block max-h-full max-w-full cursor-zoom-in object-contain"
                  onClick={expand}
                />
              </div>
            </>
          ) : (
            <div className="absolute inset-0 flex items-center justify-center">
              <PlayableVideo
                downloadHref={share.downloadDisabled ? null : downloadHref}
                fill
                key={contentHref}
                originalAllowed={safeNativeInline}
                src={contentHref}
                // The copy's address sits beside /content, which may carry ?v=.
                statusUrl={contentHref.replace(
                  /\/content(\?.*)?$/,
                  "/video-copy",
                )}
              />
            </div>
          )}
          <Button
            aria-label="Expand"
            className="absolute end-3 top-3"
            size="icon"
            variant="media-close"
            onClick={expand}
          >
            <Maximize2 aria-hidden />
          </Button>
        </section>
      ) : (
        <Empty className={cn("bg-muted", frame)}>
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <ItemIcon
                item={{
                  kind: "file",
                  mimeType: file.mimeType,
                  name: file.name,
                }}
              />
            </EmptyMedia>
            <EmptyTitle>
              {file.viewerKind !== "image" || !needsPhotoPreview(file)
                ? "This file can't be shown here"
                : previewComing
                  ? "This photo's preview isn't ready yet"
                  : "This photo has no preview"}
            </EmptyTitle>
            {previewComing ? (
              <EmptyDescription>Reload the page in a moment.</EmptyDescription>
            ) : !share.downloadDisabled && downloadHref ? (
              <EmptyDescription>Download it to open it.</EmptyDescription>
            ) : null}
          </EmptyHeader>
        </Empty>
      )}
      {full ? (
        <MediaViewer
          downloadHref={
            share.downloadDisabled || !downloadHref ? null : () => downloadHref
          }
          files={[
            // A video goes on from where it was on the page.
            full.seconds
              ? {
                  ...viewerFile,
                  contentUrl: `${contentHref}#t=${full.seconds}`,
                }
              : viewerFile,
          ]}
          index={0}
          origin={full.origin}
          onClose={() => setFull(null)}
          onIndexChange={() => {}}
        />
      ) : null}
    </PanelShell>
  );
}

type ShareData =
  | { kind: "error"; error: ShareError }
  | {
      kind: "share";
      resolution: Plain<PublicShareView>;
      nativeInline: boolean;
      previewComing: boolean;
      folderSizeBytes: number;
    };

export function SharePage({
  data,
  token,
  startFileId,
}: {
  data: ShareData;
  token: string;
  /** A file's own address was opened: it shows over its folder. */
  startFileId?: string;
}) {
  if (data.kind === "error") return <ShareErrorView error={data.error} />;
  const { resolution, nativeInline, previewComing, folderSizeBytes } = data;
  if (resolution.kind === "locked") return <ShareLockedView token={token} />;
  if (resolution.kind === "upload")
    return <UploadLinkPage link={resolution} token={token} />;
  if (resolution.kind === "folder")
    return (
      <SharedFolderPage
        folderSizeBytes={folderSizeBytes}
        key={resolution.listing.currentFolder.id}
        resolution={resolution}
        startFileId={startFileId}
        token={token}
      />
    );
  return (
    <ShareFilePage
      contentHref={`/s/${encodeURIComponent(token)}/content?v=${resolution.file.storageRevision}`}
      downloadHref={`/s/${encodeURIComponent(token)}/download`}
      file={resolution.file}
      nativeInline={nativeInline}
      previewComing={previewComing}
      share={resolution.share}
    />
  );
}
