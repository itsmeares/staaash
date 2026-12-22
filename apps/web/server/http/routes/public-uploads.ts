import { createRoute, z } from "@hono/zod-openapi";
import type { Context } from "hono";
import { getCookie } from "hono/cookie";

import { assertStorageProtocolReady } from "@/server/durable-storage-mutation";
import { errorResponses, jsonError, router } from "@/server/http/core";
import { json, jsonBody } from "@/server/http/schemas";
import { SHARE_ACCESS_COOKIE_NAME } from "@/server/sharing/access-cookie";
import {
  cancelVisitorUpload,
  completeVisitorUpload,
  prepareVisitorUpload,
  startVisitorUpload,
  writeVisitorChunk,
} from "@/server/sharing/upload";
import { readStorageIdempotencyKey } from "@/server/storage-idempotency";
import { requireStorageProtocol } from "@/server/uploads/chunk-upload";

const TokenParams = z.object({ token: z.string() });
const UploadParams = TokenParams.extend({ id: z.string() });

const link = (c: Context) => ({
  token: c.req.param("token")!,
  shareAccessCookieValue: getCookie(c, SHARE_ACCESS_COOKIE_NAME) ?? null,
});

const sending = (c: Context) => ({
  ...link(c),
  idempotencyKey: readStorageIdempotencyKey(c.req.raw),
});

const prepare = createRoute({
  method: "post",
  path: "/s/{token}/uploads/prepare",
  tags: ["Public links"],
  summary:
    "Start sending files through a link that takes them. Answers the folder to send them to, and creates the folders a folder upload needs. Send an Idempotency-Key: a retry with the same key reuses the folders the first try made.",
  request: {
    params: TokenParams,
    body: jsonBody(
      z.object({
        senderName: z.string().max(200).nullable().default(null).openapi({
          description:
            "The sender's name, when the link asks for one. Their files go into a folder with this name.",
        }),
        folderId: z.string().trim().min(1).optional().openapi({
          description:
            "The folder inside the link to send to. Left out, files go to the link's own folder.",
        }),
        paths: z
          .array(z.string().min(1).max(4096))
          .max(10_000)
          .default([])
          .openapi({
            description:
              "Folder paths of a folder upload, like `Photos/2026`. A top folder whose name is taken gets a free one.",
          }),
      }),
    ),
  },
  responses: {
    200: json(
      z.object({
        folderId: z.string(),
        folders: z.array(z.object({ path: z.string(), folderId: z.string() })),
      }),
      "Where to send each file.",
    ),
    ...errorResponses,
  },
});

const start = createRoute({
  method: "post",
  path: "/s/{token}/uploads",
  tags: ["Public links"],
  summary:
    "Start one file through a link that takes files. Send its chunks with PATCH, then complete it. Send an Idempotency-Key: a retry with the same key and body answers the same upload.",
  request: {
    params: TokenParams,
    body: jsonBody(
      z.object({
        folderId: z.string().trim().min(1),
        originalName: z.string().trim().min(1),
        mimeType: z.string().trim().min(1),
        totalSizeBytes: z.number().int().nonnegative(),
        clientModifiedAt: z.coerce.date().nullable().default(null),
      }),
    ),
  },
  responses: {
    201: json(
      z.object({
        id: z.string(),
        chunkSizeBytes: z.number().int().nullable(),
        expiresAt: z.date(),
      }),
      "Started.",
    ),
    413: { description: "Larger than the upload limit or the link's room." },
    ...errorResponses,
  },
});

const chunk = createRoute({
  method: "patch",
  path: "/s/{token}/uploads/{id}",
  tags: ["Public links"],
  summary:
    "Send one chunk as the raw body with `Content-Range: bytes start-end/total`, aligned to chunkSizeBytes.",
  request: { params: UploadParams },
  responses: {
    200: { description: "Stored. Answers `{ receivedBytes, chunkIndex }`." },
    ...errorResponses,
  },
});

const complete = createRoute({
  method: "post",
  path: "/s/{token}/uploads/{id}/complete",
  tags: ["Public links"],
  summary:
    "Verify the checksum and add the file. Never replaces a file: a taken name gets a free one.",
  request: {
    params: UploadParams,
    body: jsonBody(
      z.object({
        expectedChecksum: z
          .string()
          .trim()
          .regex(/^[a-f0-9]{64}$/i),
      }),
    ),
  },
  responses: {
    201: { description: "Added. Answers `{ name }`, the name that was sent." },
    ...errorResponses,
  },
});

const cancel = createRoute({
  method: "delete",
  path: "/s/{token}/uploads/{id}",
  tags: ["Public links"],
  summary: "Stop a file that is still uploading and delete its staged bytes.",
  request: { params: UploadParams },
  responses: { 204: { description: "Stopped." }, ...errorResponses },
});

const routes = router()
  .openapi(prepare, async (c) => {
    await assertStorageProtocolReady();
    return c.json(
      await prepareVisitorUpload({ ...sending(c), ...c.req.valid("json") }),
      200,
    );
  })
  .openapi(start, async (c) => {
    await assertStorageProtocolReady();
    const session = await startVisitorUpload({
      ...sending(c),
      ...c.req.valid("json"),
    });
    return c.json(
      {
        id: session.id,
        chunkSizeBytes: session.chunkSizeBytes,
        expiresAt: session.expiresAt,
      },
      201,
    );
  })
  .openapi(chunk, async (c) => {
    const protocolResponse = await requireStorageProtocol();
    if (protocolResponse) return protocolResponse;
    return writeVisitorChunk({
      ...link(c),
      id: c.req.valid("param").id,
      request: c.req.raw,
      body: c.env?.incoming,
    });
  })
  .openapi(complete, async (c) => {
    await assertStorageProtocolReady();
    return completeVisitorUpload({
      ...link(c),
      id: c.req.valid("param").id,
      body: c.req.valid("json"),
    });
  })
  .openapi(cancel, async (c) => {
    await cancelVisitorUpload({ ...link(c), id: c.req.valid("param").id });
    return c.body(null, 204);
  });

// Error details can carry the owner's storage numbers; visitors get the
// message and code only.
routes.onError((error) => {
  const response = jsonError(error);
  if (response.status >= 500) console.error("[uploads] Upload link", error);
  const { status, headers } = response;
  return response
    .json()
    .then(({ error: message, code }: { error: string; code?: string }) =>
      Response.json(
        { error: message, ...(code ? { code } : {}) },
        {
          status,
          headers: headers.has("retry-after")
            ? { "retry-after": headers.get("retry-after")! }
            : undefined,
        },
      ),
    );
});

export const publicUploadRoutes = routes;
