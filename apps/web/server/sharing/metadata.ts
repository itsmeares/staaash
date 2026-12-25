import { formatBytes } from "@/lib/format-bytes";
import { authService } from "@/server/auth/service";
import type { FileSummary } from "@/server/files/types";

import { sharingService } from "./service";
import { getCardPicture, getCardVideo } from "./chat-media";
import { uploadLinkTitle } from "./public-view";
import type { PublicShareContext } from "./types";

const DEFAULT_INSTANCE_NAME = "Staaash";

type CardMedia = {
  url: string;
  alt?: string;
  type?: string;
  width?: number;
  height?: number;
};

/** What a link preview (chat apps, social sites) reads from a share page. */
type ShareCard = {
  title: string;
  description: string;
  siteName: string;
  url: string;
  noindex?: boolean;
  image?: CardMedia;
  /** A player, which needs a picture to show first. */
  video?: CardMedia;
};

const escapeHtml = (value: string | number) =>
  String(value)
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");

/** The <head> tags for a share page. */
export const toMetaTags = (card: ShareCard) => {
  const { title, description, image, video } = card;
  const tag = (
    attribute: "name" | "property",
    key: string,
    value: string | number,
  ) => `<meta ${attribute}="${key}" content="${escapeHtml(value)}" />`;
  const media = (kind: "image" | "video", item?: CardMedia) =>
    item
      ? [
          tag("property", `og:${kind}`, item.url),
          ...(["alt", "type", "width", "height"] as const).flatMap((key) =>
            item[key] ? [tag("property", `og:${kind}:${key}`, item[key])] : [],
          ),
        ]
      : [];
  return [
    `<title>${escapeHtml(title)}</title>`,
    tag("name", "description", description),
    ...(card.noindex ? [tag("name", "robots", "noindex, nofollow")] : []),
    tag("property", "og:title", title),
    tag("property", "og:description", description),
    tag("property", "og:site_name", card.siteName),
    tag("property", "og:type", video ? "video.other" : "website"),
    tag("property", "og:url", card.url),
    ...media("image", image),
    ...media("video", video),
    tag("name", "twitter:card", image ? "summary_large_image" : "summary"),
    tag("name", "twitter:title", title),
    tag("name", "twitter:description", description),
    ...(image ? [tag("name", "twitter:image", image.url)] : []),
  ].join("\n    ");
};

type SharePageMetadataInput = {
  baseUrl: string;
  fileId?: string;
  folderId?: string;
  shareAccessCookieValue?: string | null;
  token: string;
  signal?: AbortSignal;
};

const toAbsoluteUrl = (path: string, baseUrl: string) =>
  new URL(path, baseUrl).toString();

const getInstanceName = async (): Promise<string> => {
  try {
    const setupState = await authService.getSetupState();
    return setupState.instanceName?.trim() || DEFAULT_INSTANCE_NAME;
  } catch {
    return DEFAULT_INSTANCE_NAME;
  }
};

const shouldExposeShareDetails = (resolution: PublicShareContext) =>
  resolution.share.status === "active" && !resolution.share.hasPassword;

const buildRootSharePath = (token: string) => `/s/${encodeURIComponent(token)}`;

const buildFolderSharePath = (token: string, folderId: string) =>
  `/s/${encodeURIComponent(token)}/f/${encodeURIComponent(folderId)}`;

const buildFileSharePath = (token: string, fileId: string) =>
  `/s/${encodeURIComponent(token)}/files/${encodeURIComponent(fileId)}`;

const buildFileCard = async (
  file: FileSummary,
  pagePath: string,
  baseUrl: string,
  siteName: string,
  signal?: AbortSignal,
): Promise<ShareCard> => {
  const [picture, video] = await Promise.all([
    getCardPicture(file, signal),
    getCardVideo(file),
  ]);
  const url = toAbsoluteUrl(pagePath, baseUrl);
  return {
    title: `${file.name} - ${siteName}`,
    description: `${file.mimeType} - ${formatBytes(file.sizeBytes)} shared via ${siteName}.`,
    siteName,
    url,
    ...(picture && {
      image: { url: `${url}/thumbnail`, alt: file.name, ...picture },
      ...(video && { video: { url: `${url}/content`, ...video } }),
    }),
  };
};

// One branch per share state the link card can show.
// fallow-ignore-next-line complexity
export const getSharePageMetadata = async ({
  baseUrl,
  fileId,
  folderId,
  shareAccessCookieValue,
  token,
  signal,
}: SharePageMetadataInput): Promise<ShareCard> => {
  const siteName = await getInstanceName();
  const fallbackPath = fileId
    ? buildFileSharePath(token, fileId)
    : folderId
      ? buildFolderSharePath(token, folderId)
      : buildRootSharePath(token);

  const fallback: ShareCard = {
    title: `${siteName} share`,
    description: `A file or folder shared via ${siteName}.`,
    siteName,
    url: toAbsoluteUrl(fallbackPath, baseUrl),
    noindex: true,
  };

  // The card can wait seconds for its picture; a password or revocation
  // added meanwhile must still hide the file's name and size.
  const stillShared = async (card: ShareCard) =>
    shouldExposeShareDetails(
      await sharingService.resolvePublicShareContext({
        token,
        shareAccessCookieValue,
        baseUrl,
      }),
    )
      ? card
      : fallback;

  try {
    const resolution = await sharingService.resolvePublicShareContext({
      token,
      requestedFolderId: folderId,
      shareAccessCookieValue,
      baseUrl,
    });

    if (!shouldExposeShareDetails(resolution)) {
      return fallback;
    }

    if (resolution.kind === "upload") {
      if (fileId || folderId) return fallback;
      return {
        title: `${uploadLinkTitle(resolution)} - ${siteName}`,
        description: `Send files through ${siteName}.`,
        siteName,
        url: fallback.url,
      };
    }

    if (fileId) {
      if (resolution.kind !== "folder") {
        return fallback;
      }

      const { file } = await sharingService.getSharedFileContent({
        token,
        fileId,
        shareAccessCookieValue,
      });

      const card = await buildFileCard(
        file,
        buildFileSharePath(token, file.id),
        baseUrl,
        siteName,
        signal,
      );
      // Throws if the file left the shared folder during the wait.
      await sharingService.getSharedFileContent({
        token,
        fileId,
        shareAccessCookieValue,
      });
      return await stillShared(card);
    }

    if (resolution.kind === "file") {
      return await stillShared(
        await buildFileCard(
          resolution.file,
          buildRootSharePath(token),
          baseUrl,
          siteName,
          signal,
        ),
      );
    }

    const folder = resolution.listing.currentFolder;
    return {
      title: `${folder.name} - ${siteName}`,
      description: `Folder shared via ${siteName}.`,
      siteName,
      url: toAbsoluteUrl(
        folderId
          ? buildFolderSharePath(token, folder.id)
          : buildRootSharePath(token),
        baseUrl,
      ),
    };
  } catch {
    return fallback;
  }
};
