import { createRoute, z } from "@hono/zod-openapi";

import {
  actorOf,
  errorResponses,
  requireUser,
  router,
} from "@/server/http/core";
import { json, jsonBody, OkSchema } from "@/server/http/schemas";
import { getShareBaseUrl } from "@/server/request";
import { toManagedShareView } from "@/server/sharing/mutation-response";
import { sharingService } from "@/server/sharing/service";

const Access = z.enum(["view", "view_upload", "upload"]);
const ACCESS_DESCRIPTION =
  "`view` shows the item. `view_upload` shows a folder and takes files into it. `upload` takes files into a folder and never shows what is in it.";

const ShareSchema = z
  .object({
    id: z.string(),
    /** Only returned when the address is new; it holds the secret token. */
    shareUrl: z.string().optional(),
    hasPassword: z.boolean(),
    downloadDisabled: z.boolean(),
    access: Access.openapi({ description: ACCESS_DESCRIPTION }),
    label: z.string().nullable().openapi({
      description: "The owner's own name for the link. Visitors never see it.",
    }),
    uploadTitle: z.string().nullable(),
    uploadNote: z.string().nullable(),
    senderName: z.enum(["off", "optional", "required"]),
    uploadLimitBytes: z.number().int().nullable(),
    receivedFiles: z.number().int(),
    receivedBytes: z.number().int(),
    lastReceivedAt: z.string().nullable(),
    expiresAt: z.string(),
    revokedAt: z.string().nullable(),
    status: z.enum(["active", "expired", "revoked"]),
  })
  .openapi("Share");

const LinkSettings = z.object({
  label: z.string().max(60).nullable().optional().openapi({
    description: "The owner's own name for the link. Empty removes it.",
  }),
  uploadTitle: z.string().max(120).nullable().optional().openapi({
    description:
      "Shown instead of the folder name on an `upload` link. Empty shows the name.",
  }),
  uploadNote: z.string().max(1000).nullable().optional(),
  senderName: z.enum(["off", "optional", "required"]).optional().openapi({
    description:
      "Whether senders give a name. Their files go into a folder with it. Left out, a `view_upload` link does not ask.",
  }),
  uploadLimitBytes: z.number().int().positive().nullable().optional().openapi({
    description: "Most bytes the link takes in. Null takes any amount.",
  }),
});

const ShareResult = json(z.object({ share: ShareSchema }), "The link.");
const ShareParams = z.object({ shareId: z.string() });
const Password = z.string().trim().min(4).max(256);

const createShare = createRoute({
  method: "post",
  path: "/api/shares",
  tags: ["Shares"],
  summary:
    "Create a public link to a file or folder, or reissue a link with a new token. `create` replaces the item's newest link, whose address stops working. `add` keeps every link and makes one more.",
  middleware: [requireUser],
  request: {
    body: jsonBody(
      z.union([
        z.object({ mode: z.literal("reissue"), shareId: z.string().min(1) }),
        LinkSettings.extend({
          mode: z.enum(["create", "add"]).default("create"),
          targetType: z.enum(["file", "folder"]),
          fileId: z.string().trim().min(1).optional(),
          folderId: z.string().trim().min(1).optional(),
          expiresAt: z.coerce.date().optional(),
          downloadDisabled: z.boolean().default(false),
          password: Password.optional(),
          access: Access.default("view").openapi({
            description: ACCESS_DESCRIPTION,
          }),
        }),
      ]),
    ),
  },
  responses: {
    200: ShareResult,
    201: ShareResult,
    ...errorResponses,
  },
});

const updateShare = createRoute({
  method: "post",
  path: "/api/shares/{shareId}/update",
  tags: ["Shares"],
  summary:
    "Change what a link does, when it expires, whether it allows downloads, its name, and how it takes files. A link that stops being `upload` gets a new address, answered as `shareUrl`, and the old one stops working.",
  middleware: [requireUser],
  request: {
    params: ShareParams,
    body: jsonBody(
      LinkSettings.extend({
        expiresAt: z.coerce.date(),
        downloadDisabled: z.boolean().default(false),
        access: Access.optional().openapi({
          description: "Left out, the link keeps doing what it does.",
        }),
      }),
    ),
  },
  responses: { 200: ShareResult, ...errorResponses },
});

const setPassword = createRoute({
  method: "post",
  path: "/api/shares/{shareId}/password",
  tags: ["Shares"],
  summary: "Set or remove a link's password.",
  middleware: [requireUser],
  request: {
    params: ShareParams,
    body: jsonBody(
      z.union([
        z.object({ password: Password }),
        z.object({ clear: z.literal(true) }),
      ]),
    ),
  },
  responses: { 200: ShareResult, ...errorResponses },
});

const revokeShare = createRoute({
  method: "post",
  path: "/api/shares/{shareId}/revoke",
  tags: ["Shares"],
  summary: "Turn a link off. It stays in the list.",
  middleware: [requireUser],
  request: { params: ShareParams },
  responses: { 200: ShareResult, ...errorResponses },
});

const deleteShare = createRoute({
  method: "post",
  path: "/api/shares/{shareId}/delete",
  tags: ["Shares"],
  summary: "Turn a link off and remove it from the list.",
  middleware: [requireUser],
  request: { params: ShareParams },
  responses: { 200: json(OkSchema, "Deleted."), ...errorResponses },
});

export const shareRoutes = router()
  .openapi(createShare, async (c) => {
    const actor = actorOf(c.var.session);
    const baseUrl = getShareBaseUrl(c.req.raw.headers);
    const body = c.req.valid("json");
    if (body.mode === "reissue") {
      const result = await sharingService.reissueShare({
        ...actor,
        shareId: body.shareId,
        baseUrl,
      });
      return c.json(
        { share: toManagedShareView(result.share, result.shareUrl) },
        200,
      );
    }
    const { mode, ...input } = body;
    const result = await sharingService.createOrReissueShare({
      ...actor,
      ...input,
      addLink: mode === "add",
      baseUrl,
    });
    return c.json(
      { share: toManagedShareView(result.share, result.shareUrl) },
      201,
    );
  })
  .openapi(updateShare, async (c) => {
    const { share, shareUrl } = await sharingService.updateShare({
      ...actorOf(c.var.session),
      shareId: c.req.valid("param").shareId,
      ...c.req.valid("json"),
      baseUrl: getShareBaseUrl(c.req.raw.headers),
    });
    return c.json({ share: toManagedShareView(share, shareUrl) }, 200);
  })
  .openapi(setPassword, async (c) => {
    const body = c.req.valid("json");
    const share = await sharingService.updateSharePassword({
      ...actorOf(c.var.session),
      shareId: c.req.valid("param").shareId,
      password: "password" in body ? body.password : null,
    });
    return c.json({ share: toManagedShareView(share) }, 200);
  })
  .openapi(revokeShare, async (c) => {
    const share = await sharingService.revokeShare({
      ...actorOf(c.var.session),
      shareId: c.req.valid("param").shareId,
    });
    return c.json({ share: toManagedShareView(share) }, 200);
  })
  .openapi(deleteShare, async (c) => {
    await sharingService.deleteShare({
      ...actorOf(c.var.session),
      shareId: c.req.valid("param").shareId,
    });
    return c.json({ ok: true as const }, 200);
  });
