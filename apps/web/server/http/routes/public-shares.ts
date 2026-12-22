import { unavailableHtml } from "@/server/sharing/unavailable-page";
import { createRoute, z } from "@hono/zod-openapi";
import type { Context } from "hono";
import { getCookie } from "hono/cookie";

import {
  applyCookie,
  errorResponses,
  jsonError,
  router,
  waitResponse,
} from "@/server/http/core";
import { json, jsonBody, OkSchema, PreviewStatus } from "@/server/http/schemas";
import {
  createMediaErrorResponse,
  MediaContentError,
} from "@/server/media/content-response";
import {
  buildShareAccessCookie,
  SHARE_ACCESS_COOKIE_NAME,
} from "@/server/sharing/access-cookie";
import {
  createArchiveResponse,
  createFileDownloadResponse,
  createPublicShareContentRouteResponse,
  createShareErrorResponse,
  createShareThumbnailResponse,
} from "@/server/sharing/public-responses";
import { sharingService } from "@/server/sharing/service";
import {
  sharedPreviewStatus,
  sharedVideoCopy,
} from "@/server/sharing/video-copy";
import { StorageEntityUnavailableError } from "@/server/storage-read-guard";

const TokenParams = z.object({ token: z.string() });
const FileParams = TokenParams.extend({ fileId: z.string() });

const accessCookie = (c: Context) =>
  getCookie(c, SHARE_ACCESS_COOKIE_NAME) ?? null;

const bytes = <const Path extends string, Params extends z.ZodObject>(
  path: Path,
  params: Params,
  summary: string,
) =>
  createRoute({
    method: "get",
    path,
    tags: ["Public links"],
    summary,
    request: { params },
    responses: {
      200: { description: "The bytes." },
      307: { description: "Go to the content." },
      404: { description: "Unavailable." },
    },
  });

const content = bytes(
  "/s/{token}/content",
  TokenParams,
  "A shared file inline. Supports Range. The original bytes carry the storageRevision as their ETag.",
);
const nestedContent = bytes(
  "/s/{token}/files/{fileId}/content",
  FileParams,
  "A file in a shared folder, inline. Supports Range. The original bytes carry the storageRevision as their ETag.",
);
const download = bytes(
  "/s/{token}/download",
  TokenParams,
  "Download a shared file. Supports Range.",
);
const nestedDownload = bytes(
  "/s/{token}/files/{fileId}/download",
  FileParams,
  "Download a file in a shared folder. Supports Range.",
);
const archive = bytes(
  "/s/{token}/archive",
  TokenParams,
  "Download a shared folder as a zip.",
);
const poster = bytes(
  "/s/{token}/poster",
  TokenParams,
  "Same as /s/{token}/thumbnail. Link cards from older versions use it.",
);
const nestedPoster = bytes(
  "/s/{token}/files/{fileId}/poster",
  FileParams,
  "Same as /s/{token}/files/{fileId}/thumbnail. Link cards from older versions use it.",
);
const preview = bytes(
  "/s/{token}/preview",
  TokenParams,
  "Redirects to the content when the browser can show it.",
);
const nestedPreview = bytes(
  "/s/{token}/files/{fileId}/preview",
  FileParams,
  "Redirects to the content when the browser can show it.",
);
const thumbnail = bytes(
  "/s/{token}/files/{fileId}/thumbnail",
  FileParams,
  "A ready thumbnail of a file in a shared folder.",
);

const rootThumbnail = bytes(
  "/s/{token}/thumbnail",
  TokenParams,
  "A shared file's ready JPEG thumbnail, used as its link card picture.",
);
const videoCopy = <const Path extends string, Params extends z.ZodObject>(
  method: "get" | "post",
  path: Path,
  params: Params,
) =>
  createRoute({
    method,
    path,
    tags: ["Public links"],
    summary:
      method === "get"
        ? "Whether the shared video's playable copy is ready."
        : "Make a playable copy of a shared video the browser cannot show. Does nothing when one exists, is being made, or failed, or when copies on first play are off.",
    request: { params },
    responses: {
      200: json(PreviewStatus, "Status."),
      ...errorResponses,
    },
  });

const videoCopyStatus = videoCopy("get", "/s/{token}/video-copy", TokenParams);
const nestedVideoCopyStatus = videoCopy(
  "get",
  "/s/{token}/files/{fileId}/video-copy",
  FileParams,
);
const makeVideoCopy = videoCopy("post", "/s/{token}/video-copy", TokenParams);
const nestedMakeVideoCopy = videoCopy(
  "post",
  "/s/{token}/files/{fileId}/video-copy",
  FileParams,
);

const nestedPreviewStatus = createRoute({
  method: "get",
  path: "/s/{token}/files/{fileId}/derivative",
  tags: ["Public links"],
  summary:
    "Whether the preview of a photo or video in a shared folder is ready: a smaller video copy, or the JPEG of a photo the browser cannot draw (RAW, HEIC, TIFF).",
  request: { params: FileParams },
  responses: { 200: json(PreviewStatus, "Status."), ...errorResponses },
});

const unlock = createRoute({
  method: "post",
  path: "/s/{token}/unlock",
  tags: ["Public links"],
  summary: "Enter a link's password. Sets a cookie for this link only.",
  request: {
    params: TokenParams,
    body: jsonBody(z.object({ password: z.string().trim().min(1).max(256) })),
  },
  responses: {
    200: json(OkSchema, "Unlocked."),
    ...errorResponses,
    ...waitResponse,
  },
});

// The share page's own waiting step, not something other clients call, so it
// stays out of the public API description.
const storageUnavailable = createRoute({
  hide: true,
  method: "get",
  path: "/s/{token}/storage-unavailable",
  tags: ["Public links"],
  summary:
    "Checks again whether a shared item is readable, then sends the visitor back.",
  request: {
    params: TokenParams,
    query: z.object({
      fileId: z.string().optional(),
      folderId: z.string().optional(),
      returnTo: z.string().optional(),
    }),
  },
  responses: {
    307: { description: "Readable again." },
    503: { description: "Still finishing a storage change." },
  },
});

const notPreviewable = () =>
  new Response("Preview not supported for this file type.", {
    status: 404,
    headers: { "content-type": "text/plain; charset=utf-8" },
  });

/** Thumbnails hide why they are missing. */
const imageError = (error: unknown) => {
  if (error instanceof StorageEntityUnavailableError) {
    return Response.json(
      { error: error.message, code: error.code },
      {
        status: error.status,
        headers: { "X-Storage-Mutation-Id": error.mutationId },
      },
    );
  }
  if (error instanceof MediaContentError)
    return createMediaErrorResponse(error);
  return createMediaErrorResponse(
    new MediaContentError(404, "Thumbnail is unavailable."),
  );
};

const routes = router()
  .openapi(rootThumbnail, (c) =>
    createShareThumbnailResponse({
      request: c.req.raw,
      ...c.req.valid("param"),
      shareAccessCookieValue: accessCookie(c),
    }).catch(imageError),
  )
  .openapi(content, (c) =>
    createPublicShareContentRouteResponse({
      request: c.req.raw,
      token: c.req.valid("param").token,
      shareAccessCookieValue: accessCookie(c),
    }),
  )
  .openapi(nestedContent, (c) =>
    createPublicShareContentRouteResponse({
      request: c.req.raw,
      ...c.req.valid("param"),
      shareAccessCookieValue: accessCookie(c),
    }),
  )
  .openapi(download, async (c) =>
    createFileDownloadResponse(
      await sharingService.getSharedFileDownload({
        token: c.req.valid("param").token,
        shareAccessCookieValue: accessCookie(c),
      }),
      c.req.raw,
    ),
  )
  .openapi(nestedDownload, async (c) =>
    createFileDownloadResponse(
      await sharingService.getSharedNestedFileDownload({
        ...c.req.valid("param"),
        shareAccessCookieValue: accessCookie(c),
      }),
      c.req.raw,
    ),
  )
  .openapi(archive, async (c) =>
    createArchiveResponse(
      await sharingService.createFolderArchive({
        token: c.req.valid("param").token,
        shareAccessCookieValue: accessCookie(c),
      }),
      c.req.raw.signal,
    ),
  )
  .openapi(poster, (c) =>
    createShareThumbnailResponse({
      request: c.req.raw,
      token: c.req.valid("param").token,
      shareAccessCookieValue: accessCookie(c),
    }).catch(imageError),
  )
  .openapi(nestedPoster, (c) =>
    createShareThumbnailResponse({
      request: c.req.raw,
      ...c.req.valid("param"),
      shareAccessCookieValue: accessCookie(c),
    }).catch(imageError),
  )
  .openapi(thumbnail, (c) =>
    createShareThumbnailResponse({
      request: c.req.raw,
      ...c.req.valid("param"),
      shareAccessCookieValue: accessCookie(c),
    }).catch(imageError),
  )
  .openapi(preview, async (c) => {
    const { token } = c.req.valid("param");
    const { file } = await sharingService.getSharedFileContent({
      token,
      shareAccessCookieValue: accessCookie(c),
    });
    if (!file.viewerKind) return notPreviewable();
    return c.redirect(`/s/${encodeURIComponent(token)}/content`, 307);
  })
  .openapi(nestedPreview, async (c) => {
    const { token, fileId } = c.req.valid("param");
    const { file } = await sharingService.getSharedNestedFileContent({
      token,
      fileId,
      shareAccessCookieValue: accessCookie(c),
    });
    if (!file.viewerKind) return notPreviewable();
    return c.redirect(
      `/s/${encodeURIComponent(token)}/files/${fileId}/content`,
      307,
    );
  })
  .openapi(nestedPreviewStatus, async (c) =>
    c.json(
      await sharedPreviewStatus({
        ...c.req.valid("param"),
        shareAccessCookieValue: accessCookie(c),
      }),
      200,
    ),
  )
  .openapi(videoCopyStatus, async (c) =>
    c.json(
      await sharedVideoCopy({
        ...c.req.valid("param"),
        shareAccessCookieValue: accessCookie(c),
        make: false,
      }),
      200,
    ),
  )
  .openapi(nestedVideoCopyStatus, async (c) =>
    c.json(
      await sharedVideoCopy({
        ...c.req.valid("param"),
        shareAccessCookieValue: accessCookie(c),
        make: false,
      }),
      200,
    ),
  )
  .openapi(makeVideoCopy, async (c) =>
    c.json(
      await sharedVideoCopy({
        ...c.req.valid("param"),
        shareAccessCookieValue: accessCookie(c),
        make: true,
      }),
      200,
    ),
  )
  .openapi(nestedMakeVideoCopy, async (c) =>
    c.json(
      await sharedVideoCopy({
        ...c.req.valid("param"),
        shareAccessCookieValue: accessCookie(c),
        make: true,
      }),
      200,
    ),
  )
  .openapi(unlock, async (c) => {
    const { token } = c.req.valid("param");
    const result = await sharingService.unlockShare({
      token,
      password: c.req.valid("json").password,
    });
    applyCookie(
      c,
      buildShareAccessCookie(
        {
          shareId: result.share.id,
          tokenLookupKey: result.share.tokenLookupKey,
          accessFingerprint: result.accessFingerprint,
          token,
        },
        c.req.raw,
      ),
    );
    return c.json({ ok: true as const }, 200);
  })
  .openapi(storageUnavailable, async (c) => {
    const { token } = c.req.valid("param");
    const { fileId, folderId, returnTo } = c.req.valid("query");
    const shareAccessCookieValue = accessCookie(c);
    try {
      if (fileId) {
        await sharingService.getSharedNestedFileContent({
          token,
          fileId,
          shareAccessCookieValue,
        });
      } else {
        await sharingService.resolvePublicShare({
          token,
          requestedFolderId: folderId,
          shareAccessCookieValue,
        });
      }
    } catch (error) {
      if (!(error instanceof StorageEntityUnavailableError)) throw error;
      return new Response(unavailableHtml, {
        status: 503,
        headers: {
          "content-type": "text/html; charset=utf-8",
          "retry-after": "10",
          "X-Storage-Mutation-Id": error.mutationId,
        },
      });
    }
    const safePrefix = `/s/${encodeURIComponent(token)}`;
    return c.redirect(
      returnTo?.startsWith(safePrefix) && !returnTo.startsWith("//")
        ? returnTo
        : safePrefix,
      307,
    );
  });

// Visitors open these links in the browser, so errors are plain text. The ones
// the page calls itself answer JSON like the rest of the API.
const PAGE_CALLS = /\/(?:unlock|video-copy|derivative)$/;
routes.onError((error, c) =>
  PAGE_CALLS.test(c.req.path)
    ? jsonError(error)
    : error instanceof MediaContentError
      ? createMediaErrorResponse(error)
      : createShareErrorResponse(error),
);

export const publicShareRoutes = routes;
