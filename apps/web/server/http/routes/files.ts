import { createRoute, z } from "@hono/zod-openapi";
import { getDb } from "@staaash/db/client";
import type { Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { defineMiddleware } from "hono/handler";
import { needsPhotoPreview } from "@staaash/config/media-types";
import {
  DERIVATIVE_KIND_PHOTO,
  DERIVATIVE_KIND_PREVIEW,
  scheduleDerivativeGenerate,
} from "@staaash/db/media-derivatives";
import {
  findStorageMutation,
  listRecentBatchMoveMutations,
} from "@staaash/db/storage-mutations";
import {
  findZipArchiveById,
  ZIP_ARCHIVE_STATUS_READY,
} from "@staaash/db/zip-archives";

import {
  DIRECT_UPLOAD_REQUEST_TOO_LARGE_MESSAGE,
  DIRECT_UPLOAD_MAX_REQUEST_BYTES,
} from "@/lib/upload-limits";
import { canAccessPrivateNamespace, isLockedClosed } from "@/server/access";
import { authService } from "@/server/auth/service";
import { createRangeResponseFromPath } from "@/server/downloads/range-response";
import {
  assertArchiveCurrent,
  requestArchive,
} from "@/server/files/archive-request";
import {
  getArchiveProgress,
  getReadableArchiveStatus,
} from "@/server/files/archive-status";
import {
  batchMoveRequestSchema,
  startBatchMove,
} from "@/server/files/batch-move-request";
import {
  clearTrash,
  startClearTrash,
  toClearTrashOperationResponse,
} from "@/server/files/clear-trash";
import { getPrivatePreviewStatus } from "@/server/files/derivative-status";
import { downloadPrivateFile } from "@/server/files/download";
import { FilesError } from "@/server/files/errors";
import {
  readFolderOperation,
  runFolderChange,
} from "@/server/files/folder-operation";
import { toBatchMoveOperationResponse } from "@/server/files/move-operation";
import { filesService } from "@/server/files/service";
import type { FilesActor, FolderMutationResult } from "@/server/files/types";
import {
  getAccessiblePrivateFile,
  keepLockedOutOfCache,
} from "@/server/files/viewer";
import {
  actorOf,
  type AppEnv,
  errorResponses,
  HttpError,
  httpError,
  isLockedOpen,
  requireUser,
  router,
  type Session,
  storageMutation,
} from "@/server/http/core";
import {
  BatchMoveOperationSchema,
  ClearTrashOperationSchema,
  FavoriteBody,
  FileMutationSchema,
  FileSchema,
  FileVersionSchema,
  FolderMutationSchema,
  FolderOperationSchema,
  json,
  jsonBody,
  PreviewStatus,
} from "@/server/http/schemas";
import { findLockedIds } from "@/server/locked/service";
import {
  createInlineContentResponse,
  createThumbnailResponse,
} from "@/server/media/derivative-content-response";
import { respondWithPrivateFile } from "@/server/media/private-file-route";
import { videoCopy } from "@/server/media/video-copy";
import {
  recordFileAccessBestEffort,
  recordFilesAccessBestEffort,
  recordFolderAccessBestEffort,
} from "@/server/retrieval/recent-tracking";
import { retrievalService } from "@/server/retrieval/service";
import { getSystemSettings } from "@/server/settings";
import { getStoragePath } from "@/server/storage";
import { assertStorageEntityReadable } from "@/server/storage-read-guard";
import { readStorageIdempotencyKey } from "@/server/storage-idempotency";
import {
  createUploadDeadline,
  InvalidMultipartBodyError,
  pairUploadRequestItems,
  parseUploadManifest,
  readUploadBody,
  readUploadForm,
  releaseUnadoptedUploads,
} from "@/server/uploads";

const user = [requireUser];
// Select all can send every ID in a folder, so a whole-selection action is
// bounded by body size, not item count. 16 MiB is several hundred thousand IDs.
const selection = [
  requireUser,
  bodyLimit({
    maxSize: 16 * 1024 * 1024,
    onError: () => {
      throw httpError(
        413,
        "SELECTION_TOO_LARGE",
        "Too many items selected. Use the folder instead.",
      );
    },
  }),
];
const selectionTooLarge = {
  413: { description: "Too many items in one request." },
};
const mutation = [requireUser, storageMutation()];

const uploadRequestTooLarge = () =>
  httpError(
    413,
    "UPLOAD_REQUEST_TOO_LARGE",
    DIRECT_UPLOAD_REQUEST_TOO_LARGE_MESSAGE,
  );

// Hono's bodyLimit reads a body without a length into memory to count it.
// This counts the bytes as they stream past, so a chunked upload goes to disk
// like any other and still cannot get past the limit.
const uploadRequestLimit = defineMiddleware<AppEnv>(async (c, next) => {
  const request = c.req.raw;
  if (!request.body) return next();
  const length = request.headers.get("content-length");
  // Node never reads past a declared length.
  if (length !== null && !request.headers.has("transfer-encoding")) {
    if (Number(length) > DIRECT_UPLOAD_MAX_REQUEST_BYTES) {
      throw uploadRequestTooLarge();
    }
    return next();
  }
  let size = 0;
  c.req.raw = new Request(request, {
    body: request.body.pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          size += chunk.byteLength;
          if (size > DIRECT_UPLOAD_MAX_REQUEST_BYTES) {
            controller.error(uploadRequestTooLarge());
          } else {
            controller.enqueue(chunk);
          }
        },
      }),
    ),
    duplex: "half",
  } as RequestInit);
  return next();
});

const FileParams = z.object({ fileId: z.string() });
const FolderParams = z.object({ folderId: z.string() });
const NameBody = z.object({ name: z.string() });
const MoveBody = z.object({
  /** Null moves the item to the top of Files. */
  destinationFolderId: z.string().nullable(),
});

const RevisionQuery = z.object({
  ifRevision: z.coerce.number().int().min(0).optional().openapi({
    description:
      "Apply only if the item is still at this storageRevision. Otherwise 409 REVISION_MISMATCH with the current item in `details`.",
  }),
});

const FavoriteSchema = z
  .object({
    kind: z.enum(["file", "folder"]),
    id: z.string(),
    isFavorite: z.boolean(),
    quickAccessPinnedAt: z.date().nullable().optional(),
  })
  .openapi("Favorite");

const fileRoute = <const Action extends string>(
  action: Action,
  summary: string,
) =>
  createRoute({
    method: "post",
    path: `/api/files/files/{fileId}/${action}`,
    tags: ["Files"],
    summary,
    middleware: mutation,
    request: { params: FileParams },
    responses: { 200: json(FileMutationSchema, "Done."), ...errorResponses },
  });

const fileBodyRoute = <const Action extends string, Body extends z.ZodType>(
  action: Action,
  summary: string,
  body: Body,
) =>
  createRoute({
    method: "post",
    path: `/api/files/files/{fileId}/${action}`,
    tags: ["Files"],
    summary,
    middleware: mutation,
    request: { params: FileParams, query: RevisionQuery, body: jsonBody(body) },
    responses: { 200: json(FileMutationSchema, "Done."), ...errorResponses },
  });

// Folder changes take Prefer: respond-async; a large tree then answers 202.
const folderResponses = {
  200: json(FolderMutationSchema, "Done."),
  202: json(FolderOperationSchema, "Started in the background."),
  ...errorResponses,
};

const folderRoute = <const Action extends string>(
  action: Action,
  summary: string,
) =>
  createRoute({
    method: "post",
    path: `/api/files/folders/{folderId}/${action}`,
    tags: ["Folders"],
    summary,
    middleware: mutation,
    request: { params: FolderParams },
    responses: folderResponses,
  });

const folderBodyRoute = <const Action extends string, Body extends z.ZodType>(
  action: Action,
  summary: string,
  body: Body,
) =>
  createRoute({
    method: "post",
    path: `/api/files/folders/{folderId}/${action}`,
    tags: ["Folders"],
    summary,
    middleware: mutation,
    request: {
      params: FolderParams,
      query: RevisionQuery,
      body: jsonBody(body),
    },
    responses: folderResponses,
  });

const renameFile = fileBodyRoute("rename", "Rename a file.", NameBody);
const moveFile = fileBodyRoute(
  "move",
  "Move a file to another folder.",
  MoveBody,
);
const trashFile = createRoute({
  method: "post",
  path: "/api/files/files/{fileId}/trash",
  tags: ["Files"],
  summary: "Move a file to the trash.",
  middleware: mutation,
  request: { params: FileParams, query: RevisionQuery },
  responses: { 200: json(FileMutationSchema, "Done."), ...errorResponses },
});
const restoreFile = fileRoute("restore", "Restore a file from the trash.");
const deleteFile = fileRoute(
  "delete",
  "Delete a trashed file for good. The bytes are removed.",
);

const VersionParams = z.object({ fileId: z.string(), versionId: z.string() });

const listVersions = createRoute({
  method: "get",
  path: "/api/files/files/{fileId}/versions",
  tags: ["Files"],
  summary:
    "Older versions of a file, newest first. Replacing a file keeps its old content here until the admin's retention days pass.",
  middleware: user,
  request: { params: FileParams },
  responses: {
    200: json(
      z.object({
        versions: z.array(FileVersionSchema),
        retentionDays: z.number().int().openapi({
          description: "How long a replaced version is kept.",
        }),
      }),
      "Versions.",
    ),
    ...errorResponses,
  },
});

const restoreVersion = createRoute({
  method: "post",
  path: "/api/files/files/{fileId}/versions/{versionId}/restore",
  tags: ["Files"],
  summary:
    "Make an older version the file's content again. The current content becomes a version in turn.",
  middleware: mutation,
  request: { params: VersionParams, query: RevisionQuery },
  responses: { 200: json(FileMutationSchema, "Done."), ...errorResponses },
});

const deleteVersion = createRoute({
  method: "post",
  path: "/api/files/files/{fileId}/versions/{versionId}/delete",
  tags: ["Files"],
  summary: "Delete an older version for good. The bytes are removed.",
  middleware: mutation,
  request: { params: VersionParams },
  responses: {
    200: json(z.object({ deletedVersionId: z.string() }), "Deleted."),
    ...errorResponses,
  },
});

const downloadVersion = createRoute({
  method: "get",
  path: "/api/files/files/{fileId}/versions/{versionId}/download",
  tags: ["Files"],
  summary: "Download an older version as an attachment. Supports Range.",
  middleware: user,
  request: { params: VersionParams },
  responses: { 200: { description: "The bytes." }, ...errorResponses },
});

const uploadNameConflicts = createRoute({
  method: "post",
  path: "/api/files/folders/{folderId}/name-conflicts",
  tags: ["Files"],
  summary:
    "Which of these file names are already taken in the folder, with the item that holds each one. Ask this before an upload to offer Replace or Keep both.",
  middleware: user,
  request: {
    params: FolderParams,
    body: jsonBody(z.object({ names: z.array(z.string()).max(1000) })),
  },
  responses: {
    200: json(
      z.object({
        taken: z.array(
          z.object({
            name: z.string(),
            kind: z.enum(["file", "folder"]),
            id: z.string(),
            storageRevision: z.number().int(),
            lostContent: z
              .object({
                sizeBytes: z.number().int(),
                checksum: z.string().nullable(),
              })
              .nullable()
              .openapi({
                description:
                  "What the file with this name held before its content went missing from storage, or null when nothing is missing. Replace repairs the file, and so does any upload of the same content.",
              }),
          }),
        ),
      }),
      "Taken names.",
    ),
    ...errorResponses,
  },
});

const deleteAllVersions = createRoute({
  method: "post",
  path: "/api/files/versions/delete-all",
  tags: ["Files"],
  summary:
    "Delete every older version you keep, for good, to free storage. Versions of files in Locked stay unless Locked is open in this browser.",
  middleware: mutation,
  responses: {
    200: json(z.object({ deletedCount: z.number().int() }), "Deleted."),
    ...errorResponses,
  },
});

const renameFolder = folderBodyRoute("rename", "Rename a folder.", NameBody);
const moveFolder = folderBodyRoute(
  "move",
  "Move a folder and everything in it.",
  MoveBody,
);
const trashFolder = createRoute({
  method: "post",
  path: "/api/files/folders/{folderId}/trash",
  tags: ["Folders"],
  summary: "Move a folder and everything in it to the trash.",
  middleware: mutation,
  request: { params: FolderParams, query: RevisionQuery },
  responses: folderResponses,
});
const restoreFolder = folderRoute(
  "restore",
  "Restore a folder from the trash.",
);

const folderOperationStatus = createRoute({
  method: "get",
  path: "/api/files/folders/operations/{operationId}",
  tags: ["Folders"],
  summary: "One folder change running in the background.",
  middleware: user,
  request: { params: z.object({ operationId: z.string() }) },
  responses: {
    200: json(FolderOperationSchema, "The change."),
    ...errorResponses,
  },
});

type FolderAccess = Parameters<
  typeof recordFolderAccessBestEffort
>[0]["action"];

/**
 * Runs a folder change in the request. With Prefer: respond-async and a large
 * tree, it starts the change in the background and returns its operation.
 */
const folderChange = async (
  c: Context<AppEnv>,
  {
    folderId,
    access,
    run,
  }: {
    folderId: string;
    access: FolderAccess;
    run: (
      actor: FilesActor,
      onPrepared?: (mutationId: string) => void,
    ) => Promise<FolderMutationResult>;
  },
) => {
  const actor = actorOf(c.var.session);
  const outcome = await runFolderChange({
    actor,
    folderId,
    idempotencyKey: c.var.idempotencyKey,
    background: /\brespond-async\b/i.test(c.req.header("prefer") ?? ""),
    change: async (onPrepared) => {
      const result = await run(actor, onPrepared);
      await recordFolderAccessBestEffort({
        ...actor,
        folderId,
        action: access,
      });
      return result;
    },
  });
  if (outcome.operation) c.header("Preference-Applied", "respond-async");
  return outcome;
};

const favoriteFile = createRoute({
  method: "post",
  path: "/api/files/files/{fileId}/favorite",
  tags: ["Files"],
  summary: "Favorite or unfavorite a file, or pin it to quick access.",
  middleware: user,
  request: { params: FileParams, body: jsonBody(FavoriteBody) },
  responses: { 200: json(FavoriteSchema, "Saved."), ...errorResponses },
});

const favoriteFolder = createRoute({
  method: "post",
  path: "/api/files/folders/{folderId}/favorite",
  tags: ["Folders"],
  summary: "Favorite or unfavorite a folder, or pin it to quick access.",
  middleware: user,
  request: { params: FolderParams, body: jsonBody(FavoriteBody) },
  responses: { 200: json(FavoriteSchema, "Saved."), ...errorResponses },
});

const openedFile = createRoute({
  method: "post",
  path: "/api/files/files/{fileId}/opened",
  tags: ["Files"],
  summary: "Note that the file was opened, for Recent.",
  middleware: user,
  request: { params: FileParams },
  responses: { 204: { description: "Noted." }, ...errorResponses },
});

const createFolder = createRoute({
  method: "post",
  path: "/api/files/folders",
  tags: ["Folders"],
  summary: "Create a folder.",
  middleware: mutation,
  request: {
    body: jsonBody(
      z.object({
        /** Null creates it at the top of Files. */
        parentId: z.string().nullable().optional(),
        name: z.string(),
      }),
    ),
  },
  responses: { 201: json(FolderMutationSchema, "Created."), ...errorResponses },
});

const ensureFolders = createRoute({
  method: "post",
  path: "/api/files/folders/ensure",
  tags: ["Folders"],
  summary:
    "Create every missing folder on the given relative paths, for folder uploads.",
  middleware: mutation,
  request: {
    body: jsonBody(
      z.object({
        folderId: z.string().trim().min(1),
        paths: z.array(z.string().min(1).max(4096)).min(1).max(10_000),
      }),
    ),
  },
  responses: {
    201: json(
      z.object({
        folders: z.array(z.object({ path: z.string(), folderId: z.string() })),
      }),
      "Every path exists.",
    ),
    ...errorResponses,
  },
});

const SWATCHES = [
  "stone",
  "red",
  "orange",
  "amber",
  "green",
  "teal",
  "blue",
  "violet",
  "pink",
] as const;

const folderAppearance = createRoute({
  method: "post",
  path: "/api/files/folders/{folderId}/appearance",
  tags: ["Folders"],
  summary: "Set a folder's color and icon. Null goes back to the default.",
  middleware: user,
  request: {
    params: FolderParams,
    body: jsonBody(
      z.object({
        color: z
          .union([
            z.enum(SWATCHES),
            z.string().regex(/^#[0-9a-f]{6}$/i),
            z.null(),
          ])
          .optional(),
        icon: z
          .string()
          .regex(/^[A-Za-z]{1,32}$/)
          .nullable()
          .optional(),
      }),
    ),
  },
  responses: {
    200: json(
      z.object({ color: z.string().nullable(), icon: z.string().nullable() }),
      "Saved.",
    ),
    ...errorResponses,
  },
});

const folderTree = createRoute({
  method: "get",
  path: "/api/files/folders/tree",
  tags: ["Folders"],
  summary: "All of your folders, for picking a destination.",
  middleware: user,
  responses: {
    200: json(
      z.object({
        instanceName: z.string(),
        folders: z.array(
          z.object({
            id: z.string(),
            parentId: z.string().nullable(),
            name: z.string(),
            pathLabel: z.string(),
            isFilesRoot: z.boolean(),
            color: z.string().nullable(),
          }),
        ),
      }),
      "Your folders.",
    ),
    ...errorResponses,
  },
});

const batchMove = createRoute({
  method: "post",
  path: "/api/files/move",
  tags: ["Files"],
  summary:
    "Move many files and folders at once. Runs in the background; poll the operation.",
  middleware: selection,
  request: { body: jsonBody(batchMoveRequestSchema) },
  responses: {
    200: json(BatchMoveOperationSchema, "Already finished."),
    202: json(BatchMoveOperationSchema, "Queued or running."),
    ...selectionTooLarge,
    ...errorResponses,
  },
});

const copyItems = createRoute({
  method: "post",
  path: "/api/files/copy",
  tags: ["Files"],
  summary:
    "Copy files and folders into a folder. A name already taken there gets a number. Copies of Locked items must stay in Locked.",
  middleware: selection,
  request: {
    body: jsonBody(batchMoveRequestSchema.omit({ source: true })),
  },
  responses: {
    200: json(
      z.object({
        copies: z.array(
          z.object({
            id: z.string(),
            kind: z.enum(["file", "folder"]),
            name: z.string(),
          }),
        ),
      }),
      "The new copies, in the order asked.",
    ),
    ...selectionTooLarge,
    ...errorResponses,
  },
});

const batchMoves = createRoute({
  method: "get",
  path: "/api/files/move",
  tags: ["Files"],
  summary: "Your recent batch moves that are unfinished or had failures.",
  middleware: user,
  responses: {
    200: json(z.array(BatchMoveOperationSchema), "Operations."),
    ...errorResponses,
  },
});

const batchMoveStatus = createRoute({
  method: "get",
  path: "/api/files/move/{mutationId}",
  tags: ["Files"],
  summary: "One batch move.",
  middleware: user,
  request: { params: z.object({ mutationId: z.string() }) },
  responses: {
    200: json(BatchMoveOperationSchema, "The move."),
    ...errorResponses,
  },
});

const emptyTrash = createRoute({
  method: "post",
  path: "/api/files/trash/clear",
  tags: ["Files"],
  summary:
    "Delete everything in your trash for good. Send Prefer: respond-async to run it in the background and poll the operation.",
  middleware: user,
  responses: {
    200: json(
      z.object({
        deletedFolderCount: z.number().int(),
        deletedFileCount: z.number().int(),
      }),
      "Emptied.",
    ),
    202: json(ClearTrashOperationSchema, "Started in the background."),
    ...errorResponses,
  },
});

const emptyTrashStatus = createRoute({
  method: "get",
  path: "/api/files/trash/clear/{mutationId}",
  tags: ["Files"],
  summary: "One background Empty trash run.",
  middleware: user,
  request: { params: z.object({ mutationId: z.string() }) },
  responses: {
    200: json(ClearTrashOperationSchema, "The run."),
    ...errorResponses,
  },
});

const ArchiveStatus = z.string().openapi({
  description: "queued, processing, ready, or failed.",
});

const createArchive = createRoute({
  method: "post",
  path: "/api/files/archives",
  tags: ["Archives"],
  summary: "Start building a zip of files and folders.",
  middleware: selection,
  request: {
    body: jsonBody(z.object({ ids: z.array(z.string()).min(1) })),
  },
  responses: {
    200: json(
      z.object({ archiveId: z.string(), status: ArchiveStatus }),
      "Queued, or already built.",
    ),
    ...selectionTooLarge,
    ...errorResponses,
  },
});

const archiveStatus = createRoute({
  method: "get",
  path: "/api/files/archives/{archiveId}",
  tags: ["Archives"],
  summary: "Whether a zip is ready.",
  middleware: user,
  request: { params: z.object({ archiveId: z.string() }) },
  responses: {
    200: json(
      z.object({
        status: ArchiveStatus,
        fileCount: z.number().int().nullable(),
        sizeBytes: z.string().nullable(),
        processedBytes: z.string().nullable().openapi({
          description:
            "Bytes of the files packed so far, while the zip is being made.",
        }),
        totalBytes: z.string().nullable().openapi({
          description: "Bytes of all files that go into the zip.",
        }),
        error: z.string().nullable(),
      }),
      "The archive.",
    ),
    ...errorResponses,
  },
});

const archiveDownload = createRoute({
  method: "get",
  path: "/api/files/archives/{archiveId}/download",
  tags: ["Archives"],
  summary: "Download a ready zip. Supports Range.",
  middleware: user,
  request: { params: z.object({ archiveId: z.string() }) },
  responses: { 200: { description: "The zip bytes." }, ...errorResponses },
});

const fileBytes = (path: string, summary: string) =>
  createRoute({
    method: "get",
    path: `/api/files/files/{fileId}/${path}`,
    tags: ["Files"],
    summary,
    middleware: user,
    request: { params: FileParams },
    responses: { 200: { description: "The bytes." }, ...errorResponses },
  });

const download = fileBytes(
  "download",
  "Download a file as an attachment. Supports Range.",
);
const content = fileBytes(
  "content",
  "The file inline, or its browser-friendly preview. Supports Range. The original bytes carry the storageRevision as their ETag.",
);
const saveContent = createRoute({
  method: "post",
  path: "/api/files/files/{fileId}/content",
  tags: ["Files"],
  summary:
    "Replace a file's content with the request body, as after editing it. The file keeps its id, name and place, and its old content stays as an older version. If the file changed, moved or was renamed since `ifRevision`, nothing is saved: 409 REVISION_MISMATCH with its current state in `details`. Send an Idempotency-Key.",
  middleware: [
    requireUser,
    uploadRequestLimit,
    storageMutation((key) => `${key}:0`),
  ],
  request: {
    params: FileParams,
    query: z.object({
      ifRevision: z.coerce
        .number()
        .int()
        .min(0)
        .openapi({
          description: "The storageRevision of the content that was edited.",
          // Coercion reads as "anything" to the schema writer; the route
          // requires a whole number.
          type: "integer",
          minimum: 0,
          param: { required: true },
        }),
      editSession: z.string().min(1).max(100).optional().openapi({
        description:
          "A random id for one editing sitting. The first save of a sitting keeps the old content as a version; later saves with the same id replace the content without another version. The content from before the first such save of a file is kept until deleted.",
      }),
    }),
    body: {
      required: true,
      content: {
        "application/octet-stream": {
          schema: { type: "string", format: "binary" },
        },
      },
    },
  },
  responses: {
    200: json(z.object({ file: FileSchema }), "Saved."),
    413: { description: "Too large for a single request." },
    ...errorResponses,
  },
});
const thumbnail = fileBytes("thumbnail", "A small image of the file.");
const preview = createRoute({
  method: "get",
  path: "/api/files/files/{fileId}/preview",
  tags: ["Files"],
  summary: "Redirects to the inline content when the browser can show it.",
  middleware: user,
  request: { params: FileParams },
  responses: { 307: { description: "Go to the content." }, ...errorResponses },
});

const derivativeStatus = createRoute({
  method: "get",
  path: "/api/files/files/{fileId}/derivative",
  tags: ["Files"],
  summary:
    "Whether the file's browser-friendly preview is ready: a smaller video copy, or the JPEG of a photo the browser cannot draw (RAW, HEIC, TIFF).",
  middleware: user,
  request: { params: FileParams },
  responses: { 200: json(PreviewStatus, "Status."), ...errorResponses },
});

const queueDerivative = createRoute({
  method: "post",
  path: "/api/files/files/{fileId}/derivative",
  tags: ["Files"],
  summary: "Build the video's browser-friendly preview again.",
  middleware: user,
  request: { params: FileParams },
  responses: { 200: json(PreviewStatus, "Queued."), ...errorResponses },
});

const videoCopyRoute = (method: "get" | "post") =>
  createRoute({
    method,
    path: "/api/files/files/{fileId}/video-copy",
    tags: ["Files"],
    summary:
      method === "get"
        ? "Whether the video's playable copy is ready."
        : "Make a playable copy of a video the browser cannot show. Does nothing when one exists, is being made, or failed, or when copies on first play are off.",
    middleware: user,
    request: { params: FileParams },
    responses: { 200: json(PreviewStatus, "Status."), ...errorResponses },
  });
const videoCopyStatus = videoCopyRoute("get");
const makeVideoCopy = videoCopyRoute("post");

const directUpload = createRoute({
  method: "post",
  path: "/api/files/files",
  tags: ["Uploads"],
  summary:
    "Upload small files in one multipart request: `folderId`, a JSON `manifest`, and `files`. Large files use upload sessions.",
  middleware: [
    requireUser,
    uploadRequestLimit,
    storageMutation((key) => `${key}:0`),
  ],
  request: {
    body: {
      required: true,
      content: {
        // A plain schema: it documents the body, and the handler parses it.
        "multipart/form-data": {
          schema: {
            type: "object",
            required: ["manifest", "files"],
            properties: {
              folderId: {
                type: "string",
                description: "The target folder; the files root if left out.",
              },
              manifest: {
                type: "string",
                description:
                  "JSON array, one entry per file in the same order: `clientKey`, `originalName`, optional `expectedChecksum`, `conflictStrategy` (`fail`, `safeRename`, `replace`), `clientModifiedAt`, and with `replace` an optional `ifRevision` and `ifFileId`: replace only if the existing file is still at that storageRevision and has that id, otherwise 409 REVISION_MISMATCH with the current file in `details`. An optional `idempotencyKey` per file replaces `<Idempotency-Key>:<index>` as that file's retry key, so one file of the request can be retried on its own.",
              },
              files: {
                type: "array",
                items: { type: "string", format: "binary" },
              },
            },
          },
        },
      },
    },
  },
  responses: {
    201: json(
      z.object({
        uploadedFiles: z.array(FileSchema),
        conflicts: z.array(z.unknown()),
      }),
      "Uploaded.",
    ),
    413: { description: "Too large for a single request." },
    ...errorResponses,
  },
});

/** Hides storage and queue errors behind one safe message. */
const safePreview = async <T>(message: string, work: () => Promise<T>) => {
  try {
    return await work();
  } catch (error) {
    if (typeof (error as { status?: unknown })?.status === "number") {
      throw error;
    }
    throw httpError(503, "PREVIEW_UNAVAILABLE", message);
  }
};

const ownVideoCopy = (actor: FilesActor, fileId: string, make: boolean) =>
  safePreview("Preview status unavailable.", async () => {
    const file = await findOwnFile(actor, fileId);
    if (!file.mimeType.startsWith("video/")) {
      throw httpError(404, "NOT_A_VIDEO", "This file is not a video.");
    }
    return videoCopy(fileId, make);
  });

/** Only visible files this user may read can be served or derived. */
const findOwnFile = async (actor: FilesActor, fileId: string) => {
  const file = await getDb()
    .selectFrom("File")
    .leftJoin("Folder", "Folder.id", "File.folderId")
    .select([
      "File.ownerUserId",
      "File.mimeType",
      "File.originalName",
      "File.folderId",
      "Folder.locked",
    ])
    .where("File.id", "=", fileId)
    .where("File.deletedAt", "is", null)
    .executeTakeFirst();
  if (
    !file ||
    !canAccessPrivateNamespace({
      ...actor,
      namespaceOwnerUserId: file.ownerUserId,
    })
  ) {
    throw new FilesError("FILE_NOT_FOUND");
  }
  if (isLockedClosed(actor, { locked: file.locked ?? false })) {
    throw new FilesError("LOCKED");
  }
  return file;
};

/** Moves that touch Locked stay hidden from keys and devices, which never see it. */
const hideLockedMoves = async (
  session: Session,
  operations: ReturnType<typeof toBatchMoveOperationResponse>[],
) => {
  if (!session.deviceName && !session.key) return operations;
  const ids = operations.flatMap((operation) => [
    ...(operation.destinationFolderId ? [operation.destinationFolderId] : []),
    ...(operation.items ?? []).map((item) => item.id),
  ]);
  const locked = new Set(await findLockedIds(session.user.id, ids));
  return operations.filter(
    (operation) =>
      !locked.has(operation.destinationFolderId ?? "") &&
      !(operation.items ?? []).some((item) => locked.has(item.id)),
  );
};

/** A zip of Locked items opens only while Locked is open. */
const assertArchiveAccess = (
  actor: FilesActor,
  archive: { userId: string; idsJson: unknown },
) => {
  if (
    !canAccessPrivateNamespace({
      ...actor,
      namespaceOwnerUserId: archive.userId,
    })
  ) {
    throw new FilesError("FILE_NOT_FOUND");
  }
  const locked =
    (archive.idsJson as { locked?: unknown } | null)?.locked === true;
  if (isLockedClosed(actor, { locked })) throw new FilesError("LOCKED");
  return { locked };
};

const FOLDER_ACCESS_BATCH_SIZE = 8;

const trackEnsuredFolderAccess = async (
  actor: FilesActor,
  folders: Array<{ folderId: string }>,
) => {
  for (
    let index = 0;
    index < folders.length;
    index += FOLDER_ACCESS_BATCH_SIZE
  ) {
    await Promise.all(
      folders
        .slice(index, index + FOLDER_ACCESS_BATCH_SIZE)
        .map(({ folderId }) =>
          recordFolderAccessBestEffort({
            ...actor,
            folderId,
            action: "uploaded",
          }),
        ),
    );
  }
};

const setFavorite = <Kind extends "file" | "folder">(
  kind: Kind,
  actor: FilesActor,
  id: string,
  { isFavorite, quickAccessPinned }: z.infer<typeof FavoriteBody>,
) => {
  if (kind === "file") {
    return quickAccessPinned === undefined
      ? retrievalService.setFileFavorite({
          ...actor,
          fileId: id,
          isFavorite: isFavorite ?? true,
        })
      : retrievalService.setFileFavoriteQuickAccess({
          ...actor,
          fileId: id,
          quickAccessPinned,
        });
  }
  return quickAccessPinned === undefined
    ? retrievalService.setFolderFavorite({
        ...actor,
        folderId: id,
        isFavorite: isFavorite ?? true,
      })
    : retrievalService.setFolderFavoriteQuickAccess({
        ...actor,
        folderId: id,
        quickAccessPinned,
      });
};

export const filesRoutes = router()
  .openapi(renameFile, async (c) => {
    const actor = actorOf(c.var.session);
    const { fileId } = c.req.valid("param");
    const result = await filesService.renameFile({
      ...actor,
      ifRevision: c.req.valid("query").ifRevision,
      fileId,
      name: c.req.valid("json").name,
      idempotencyKey: c.var.idempotencyKey,
    });
    await recordFileAccessBestEffort({ ...actor, fileId, action: "renamed" });
    return c.json(result, 200);
  })
  .openapi(moveFile, async (c) => {
    const actor = actorOf(c.var.session);
    const { fileId } = c.req.valid("param");
    const result = await filesService.moveFile({
      ...actor,
      ifRevision: c.req.valid("query").ifRevision,
      fileId,
      destinationFolderId: c.req.valid("json").destinationFolderId,
      idempotencyKey: c.var.idempotencyKey,
    });
    await recordFileAccessBestEffort({ ...actor, fileId, action: "moved" });
    return c.json(result, 200);
  })
  .openapi(trashFile, async (c) => {
    const actor = actorOf(c.var.session);
    const { fileId } = c.req.valid("param");
    const result = await filesService.trashFile({
      ...actor,
      ifRevision: c.req.valid("query").ifRevision,
      fileId,
      idempotencyKey: c.var.idempotencyKey,
    });
    await recordFileAccessBestEffort({ ...actor, fileId, action: "trashed" });
    return c.json(result, 200);
  })
  .openapi(restoreFile, async (c) => {
    const actor = actorOf(c.var.session);
    const { fileId } = c.req.valid("param");
    const result = await filesService.restoreFile({
      ...actor,
      fileId,
      idempotencyKey: c.var.idempotencyKey,
    });
    await recordFileAccessBestEffort({ ...actor, fileId, action: "restored" });
    return c.json(result, 200);
  })
  .openapi(deleteFile, async (c) =>
    c.json(
      await filesService.deleteFile({
        ...actorOf(c.var.session),
        fileId: c.req.valid("param").fileId,
        idempotencyKey: c.var.idempotencyKey,
      }),
      200,
    ),
  )
  .openapi(listVersions, async (c) =>
    c.json(
      await filesService.listFileVersions({
        ...actorOf(c.var.session),
        fileId: c.req.valid("param").fileId,
      }),
      200,
    ),
  )
  .openapi(restoreVersion, async (c) => {
    const actor = actorOf(c.var.session);
    const { fileId, versionId } = c.req.valid("param");
    const result = await filesService.restoreFileVersion({
      ...actor,
      fileId,
      versionId,
      ifRevision: c.req.valid("query").ifRevision,
      idempotencyKey: c.var.idempotencyKey,
    });
    await recordFileAccessBestEffort({ ...actor, fileId, action: "uploaded" });
    return c.json(result, 200);
  })
  .openapi(deleteVersion, async (c) => {
    const { fileId, versionId } = c.req.valid("param");
    return c.json(
      await filesService.deleteFileVersion({
        ...actorOf(c.var.session),
        fileId,
        versionId,
        idempotencyKey: c.var.idempotencyKey,
      }),
      200,
    );
  })
  .openapi(uploadNameConflicts, async (c) =>
    c.json(
      await filesService.findUploadNameConflicts({
        ...actorOf(c.var.session),
        folderId: c.req.valid("param").folderId,
        names: c.req.valid("json").names,
      }),
      200,
    ),
  )
  .openapi(deleteAllVersions, async (c) =>
    c.json(
      await filesService.deleteAllFileVersions(actorOf(c.var.session)),
      200,
    ),
  )
  .openapi(downloadVersion, async (c) => {
    const { fileId, versionId } = c.req.valid("param");
    const { file, version, downloadName } =
      await filesService.getFileVersionContent({
        ...actorOf(c.var.session),
        fileId,
        versionId,
      });
    const response = await createRangeResponseFromPath(
      c.req.raw,
      getStoragePath(version.storageKey),
      Number(version.sizeBytes),
      version.mimeType || "application/octet-stream",
      downloadName,
      { checksum: version.contentChecksum },
    );
    if (!response) throw new FilesError("FILE_VERSION_DAMAGED");
    return keepLockedOutOfCache(file, response);
  })
  .openapi(renameFolder, async (c) => {
    const { folderId } = c.req.valid("param");
    const { ifRevision } = c.req.valid("query");
    const { name } = c.req.valid("json");
    const { operation, result } = await folderChange(c, {
      folderId,
      access: "renamed",
      run: (actor, onStorageMutationPrepared) =>
        filesService.renameFolder({
          ...actor,
          ifRevision,
          folderId,
          name,
          idempotencyKey: c.var.idempotencyKey,
          onStorageMutationPrepared,
        }),
    });
    return operation ? c.json(operation, 202) : c.json(result, 200);
  })
  .openapi(moveFolder, async (c) => {
    const { folderId } = c.req.valid("param");
    const { ifRevision } = c.req.valid("query");
    const { destinationFolderId } = c.req.valid("json");
    const { operation, result } = await folderChange(c, {
      folderId,
      access: "moved",
      run: (actor, onStorageMutationPrepared) =>
        filesService.moveFolder({
          ...actor,
          ifRevision,
          folderId,
          destinationFolderId,
          idempotencyKey: c.var.idempotencyKey,
          onStorageMutationPrepared,
        }),
    });
    return operation ? c.json(operation, 202) : c.json(result, 200);
  })
  .openapi(trashFolder, async (c) => {
    const { folderId } = c.req.valid("param");
    const { ifRevision } = c.req.valid("query");
    const { operation, result } = await folderChange(c, {
      folderId,
      access: "trashed",
      run: (actor, onStorageMutationPrepared) =>
        filesService.trashFolder({
          ...actor,
          ifRevision,
          folderId,
          idempotencyKey: c.var.idempotencyKey,
          onStorageMutationPrepared,
        }),
    });
    return operation ? c.json(operation, 202) : c.json(result, 200);
  })
  .openapi(restoreFolder, async (c) => {
    const { folderId } = c.req.valid("param");
    const { operation, result } = await folderChange(c, {
      folderId,
      access: "restored",
      run: (actor, onStorageMutationPrepared) =>
        filesService.restoreFolder({
          ...actor,
          folderId,
          idempotencyKey: c.var.idempotencyKey,
          onStorageMutationPrepared,
        }),
    });
    return operation ? c.json(operation, 202) : c.json(result, 200);
  })
  .openapi(folderOperationStatus, async (c) => {
    const { operationId } = c.req.valid("param");
    const operation = await readFolderOperation(
      operationId,
      actorOf(c.var.session),
    );
    if (!operation) {
      throw httpError(404, "OPERATION_NOT_FOUND", "Operation not found.");
    }
    c.header("cache-control", "no-store");
    return c.json(operation, 200);
  })
  .openapi(favoriteFile, async (c) =>
    c.json(
      await setFavorite(
        "file",
        actorOf(c.var.session),
        c.req.valid("param").fileId,
        c.req.valid("json"),
      ),
      200,
    ),
  )
  .openapi(favoriteFolder, async (c) =>
    c.json(
      await setFavorite(
        "folder",
        actorOf(c.var.session),
        c.req.valid("param").folderId,
        c.req.valid("json"),
      ),
      200,
    ),
  )
  .openapi(openedFile, async (c) => {
    await recordFileAccessBestEffort({
      ...actorOf(c.var.session),
      fileId: c.req.valid("param").fileId,
      action: "opened",
    });
    return c.body(null, 204);
  })
  .openapi(createFolder, async (c) => {
    const actor = actorOf(c.var.session);
    const body = c.req.valid("json");
    const result = await filesService.createFolder({
      ...actor,
      parentId: body.parentId || null,
      name: body.name,
      idempotencyKey: c.var.idempotencyKey,
    });
    await recordFolderAccessBestEffort({
      ...actor,
      folderId: result.folder.id,
      action: "created",
    });
    return c.json(result, 201);
  })
  .openapi(ensureFolders, async (c) => {
    const actor = actorOf(c.var.session);
    const { folderId, paths } = c.req.valid("json");
    const result = await filesService.ensureFolderPaths({
      ...actor,
      parentId: folderId,
      paths,
    });
    await trackEnsuredFolderAccess(actor, result.folders);
    return c.json(result, 201);
  })
  .openapi(folderAppearance, async (c) => {
    const folder = await filesService.setFolderAppearance({
      ...actorOf(c.var.session),
      folderId: c.req.valid("param").folderId,
      ...c.req.valid("json"),
    });
    return c.json(
      { color: folder.color ?? null, icon: folder.icon ?? null },
      200,
    );
  })
  .openapi(folderTree, async (c) => {
    const [folders, setup] = await Promise.all([
      filesService.listFolderTree(actorOf(c.var.session)),
      authService.getSetupState(),
    ]);
    c.header("cache-control", "no-store");
    return c.json(
      { instanceName: setup.instanceName?.trim() || "Staaash", folders },
      200,
    );
  })
  .openapi(batchMove, async (c) => {
    const { session } = c.var;
    const { mutationId, operation } = await startBatchMove({
      ownerUserId: session.user.id,
      idempotencyKey: readStorageIdempotencyKey(c.req.raw),
      request: c.req.valid("json"),
      access: {
        lockedOpen: isLockedOpen(session),
        browser: !session.deviceName && !session.key,
      },
    });
    c.header("X-Storage-Mutation-Id", mutationId);
    return operation.status === "queued" || operation.status === "running"
      ? c.json(operation, 202)
      : c.json(operation, 200);
  })
  .openapi(copyItems, async (c) =>
    c.json(
      await filesService.copyItems({
        ...actorOf(c.var.session),
        ...c.req.valid("json"),
      }),
      200,
    ),
  )
  .openapi(batchMoves, async (c) => {
    const mutations = await listRecentBatchMoveMutations({
      ownerUserId: c.var.session.user.id,
    });
    c.header("cache-control", "no-store");
    return c.json(
      await hideLockedMoves(
        c.var.session,
        mutations
          .map(toBatchMoveOperationResponse)
          .filter(
            (operation) =>
              operation.status !== "succeeded" ||
              (operation.response?.failedCount ?? 0) > 0,
          ),
      ),
      200,
    );
  })
  .openapi(batchMoveStatus, async (c) => {
    const { session } = c.var;
    const mutation = await findStorageMutation(c.req.valid("param").mutationId);
    if (
      !mutation ||
      mutation.kind !== "batch_move" ||
      mutation.parentId !== null ||
      !canAccessPrivateNamespace({
        ...actorOf(session),
        namespaceOwnerUserId: mutation.ownerUserId,
      })
    ) {
      throw httpError(404, "MOVE_NOT_FOUND", "Move operation not found.");
    }
    const [operation] = await hideLockedMoves(session, [
      toBatchMoveOperationResponse(mutation),
    ]);
    if (!operation) {
      throw httpError(404, "MOVE_NOT_FOUND", "Move operation not found.");
    }
    c.header("cache-control", "no-store");
    c.header("X-Storage-Mutation-Id", mutation.id);
    return c.json(operation, 200);
  })
  .openapi(emptyTrash, async (c) => {
    const actor = actorOf(c.var.session);
    const idempotencyKey = readStorageIdempotencyKey(c.req.raw);
    if (/\brespond-async\b/i.test(c.req.header("prefer") ?? "")) {
      const operation = await startClearTrash(actor, idempotencyKey);
      c.header("Preference-Applied", "respond-async");
      c.header("X-Storage-Mutation-Id", operation.operationId);
      return c.json(operation, 202);
    }
    const { mutationId, result } = await clearTrash(actor, idempotencyKey);
    c.header("X-Storage-Mutation-Id", mutationId);
    return c.json(result, 200);
  })
  .openapi(emptyTrashStatus, async (c) => {
    const mutation = await findStorageMutation(c.req.valid("param").mutationId);
    if (
      !mutation ||
      mutation.kind !== "clear_trash" ||
      mutation.parentId !== null ||
      !canAccessPrivateNamespace({
        ...actorOf(c.var.session),
        namespaceOwnerUserId: mutation.ownerUserId,
      })
    ) {
      throw httpError(404, "OPERATION_NOT_FOUND", "Operation not found.");
    }
    c.header("cache-control", "no-store");
    c.header("X-Storage-Mutation-Id", mutation.id);
    return c.json(toClearTrashOperationResponse(mutation), 200);
  })
  .openapi(createArchive, async (c) =>
    c.json(
      await requestArchive(actorOf(c.var.session), c.req.valid("json").ids),
      200,
    ),
  )
  .openapi(archiveStatus, async (c) => {
    const archive = await findZipArchiveById(c.req.valid("param").archiveId);
    if (!archive) throw new FilesError("FILE_NOT_FOUND");
    assertArchiveAccess(actorOf(c.var.session), archive);
    const progress = await getArchiveProgress(archive);
    return c.json(
      {
        status: await getReadableArchiveStatus(archive),
        fileCount: archive.fileCount ?? progress.fileCount,
        sizeBytes: archive.sizeBytes?.toString() ?? null,
        processedBytes: progress.processedBytes,
        totalBytes: progress.totalBytes,
        error: archive.error,
      },
      200,
    );
  })
  // Request wiring; each branch is one response.
  // fallow-ignore-next-line complexity
  .openapi(archiveDownload, async (c) => {
    const archive = await findZipArchiveById(c.req.valid("param").archiveId);
    if (
      !archive ||
      archive.status !== ZIP_ARCHIVE_STATUS_READY ||
      !archive.storageKey
    ) {
      throw new FilesError("FILE_NOT_FOUND");
    }
    const { locked } = assertArchiveAccess(actorOf(c.var.session), archive);
    await assertStorageEntityReadable("archive", archive.id);
    await assertArchiveCurrent(archive, locked);
    const response = await createRangeResponseFromPath(
      c.req.raw,
      getStoragePath(archive.storageKey),
      Number(archive.sizeBytes ?? 0),
      "application/zip",
      archive.fileName ?? "staaash-files.zip",
    );
    if (!response) throw new FilesError("FILE_NOT_FOUND");
    return keepLockedOutOfCache({ locked }, response);
  })
  .openapi(download, (c) =>
    downloadPrivateFile({
      request: c.req.raw,
      session: c.var.session,
      fileId: c.req.valid("param").fileId,
    }),
  )
  .openapi(content, (c) =>
    respondWithPrivateFile({
      session: c.var.session,
      fileId: c.req.valid("param").fileId,
      unavailable: "Content unavailable.",
      respond: (file) =>
        createInlineContentResponse({ request: c.req.raw, file }),
    }),
  )
  .openapi(saveContent, async (c) => {
    const actor = actorOf(c.var.session);
    const { fileId } = c.req.valid("param");
    const file = await findOwnFile(actor, fileId);
    const body = await readUploadBody(c.req.raw, {
      name: file.originalName,
      type: file.mimeType,
    });
    let result: Awaited<ReturnType<typeof filesService.uploadFiles>>;
    try {
      result = await filesService.uploadFiles({
        ...actor,
        folderId: file.folderId,
        items: [
          {
            clientKey: "save",
            originalName: file.originalName,
            conflictStrategy: "replace",
            ifFileId: fileId,
            ifRevision: c.req.valid("query").ifRevision,
            editSession: c.req.valid("query").editSession,
            replaceOnly: true,
            clientModifiedAt: new Date(),
            file: body,
          },
        ],
        signal: c.req.raw.signal,
        idempotencyKey: c.var.idempotencyKey,
      });
    } finally {
      await releaseUnadoptedUploads([body]);
    }
    const saved = result.uploadedFiles[0];
    if (!saved) throw new FilesError("FILE_NOT_FOUND");
    await recordFileAccessBestEffort({ ...actor, fileId, action: "edited" });
    return c.json({ file: saved }, 200);
  })
  .openapi(thumbnail, (c) =>
    respondWithPrivateFile({
      session: c.var.session,
      fileId: c.req.valid("param").fileId,
      unavailable: "Thumbnail unavailable.",
      respond: (file) => createThumbnailResponse({ request: c.req.raw, file }),
    }),
  )
  .openapi(preview, async (c) => {
    const { fileId } = c.req.valid("param");
    const file = await getAccessiblePrivateFile({
      ...actorOf(c.var.session),
      fileId,
    });
    if (!file.viewerKind) {
      throw httpError(
        404,
        "PREVIEW_UNSUPPORTED",
        "Preview not supported for this file type.",
      );
    }
    return c.redirect(`/api/files/files/${fileId}/content`, 307);
  })
  .openapi(derivativeStatus, async (c) => {
    const { fileId } = c.req.valid("param");
    const status = await safePreview(
      "Preview status unavailable.",
      async () => {
        const file = await findOwnFile(actorOf(c.var.session), fileId);
        return getPrivatePreviewStatus(
          fileId,
          needsPhotoPreview({
            mimeType: file.mimeType,
            name: file.originalName,
          })
            ? DERIVATIVE_KIND_PHOTO
            : DERIVATIVE_KIND_PREVIEW,
        );
      },
    );
    return c.json(status, 200);
  })
  .openapi(videoCopyStatus, async (c) =>
    c.json(
      await ownVideoCopy(
        actorOf(c.var.session),
        c.req.valid("param").fileId,
        false,
      ),
      200,
    ),
  )
  .openapi(makeVideoCopy, async (c) =>
    c.json(
      await ownVideoCopy(
        actorOf(c.var.session),
        c.req.valid("param").fileId,
        true,
      ),
      200,
    ),
  )
  .openapi(queueDerivative, async (c) => {
    const { fileId } = c.req.valid("param");
    const queue = <T>(work: () => Promise<T>) =>
      safePreview("Failed to queue preview.", work);
    const file = await queue(() => findOwnFile(actorOf(c.var.session), fileId));
    if (!file.mimeType.startsWith("video/")) {
      throw httpError(
        400,
        "PREVIEW_UNSUPPORTED",
        "Preview generation is only supported for video files.",
      );
    }
    if (!(await getSystemSettings()).mediaPreviewEnabled) {
      throw httpError(
        409,
        "PREVIEWS_DISABLED",
        "Smaller video copies are off.",
      );
    }
    const { job } = await queue(() =>
      scheduleDerivativeGenerate({ fileId, reason: "manual-regenerate" }),
    );
    return c.json(
      {
        status: job.status === "running" ? "processing" : "queued",
        generatedAt: null,
      },
      200,
    );
  })
  .openapi(directUpload, async (c) => {
    const actor = actorOf(c.var.session);
    let form: Awaited<ReturnType<typeof readUploadForm>>;
    try {
      form = await readUploadForm(c.req.raw, await createUploadDeadline());
    } catch (error) {
      if (!(error instanceof InvalidMultipartBodyError)) throw error;
      if (error.cause instanceof HttpError) throw error.cause;
      throw httpError(
        400,
        "INVALID_MULTIPART_BODY",
        "The upload request was incomplete or invalid.",
      );
    }
    let result: Awaited<ReturnType<typeof filesService.uploadFiles>>;
    try {
      result = await filesService.uploadFiles({
        ...actor,
        folderId: form.fields.get("folderId") ?? null,
        items: pairUploadRequestItems(
          parseUploadManifest(form.fields.get("manifest")),
          form.files,
        ),
        signal: c.req.raw.signal,
        idempotencyKey: c.var.idempotencyKey,
      });
    } finally {
      await releaseUnadoptedUploads(form.files);
    }
    await recordFilesAccessBestEffort({
      ...actor,
      fileIds: result.uploadedFiles.map((file) => file.id),
      action: "uploaded",
    });
    if (result.conflicts.length > 0) {
      return c.json(
        {
          error:
            "One or more files conflicted with existing names in this folder.",
          code: "FILE_NAME_CONFLICT",
          ...result,
        },
        409,
      );
    }
    return c.json(result, 201);
  });
