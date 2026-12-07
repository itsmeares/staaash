import { createRoute, z } from "@hono/zod-openapi";

import { getDesktopReleaseUrl } from "@/server/desktop-release";
import {
  findFileToOpen,
  openTicketFileId,
  sealOpenTicket,
} from "@/server/desktop-open";
import { FilesError } from "@/server/files/errors";
import {
  actorOf,
  errorResponses,
  httpError,
  requireDevice,
  requireUser,
  router,
} from "@/server/http/core";
import { json, jsonBody } from "@/server/http/schemas";

const openTicket = createRoute({
  method: "post",
  path: "/api/desktop/open-ticket",
  tags: ["Devices"],
  summary:
    "A short-lived ticket to open one of your files in the desktop app, through a staaash://open link. Only a browser asks for one, and never for a file in Locked.",
  middleware: [requireUser],
  request: { body: jsonBody(z.object({ fileId: z.string() })) },
  responses: {
    200: json(
      z.object({ ticket: z.string(), expiresAt: z.number() }),
      "Put the ticket in the staaash://open link.",
    ),
    ...errorResponses,
  },
});

const openFile = createRoute({
  method: "post",
  path: "/api/desktop/open",
  tags: ["Devices"],
  summary:
    "The file a ticket names, for the desktop app to open. The ticket must belong to the device's own account, be under two minutes old, and not have been used before.",
  middleware: [requireUser, requireDevice],
  request: { body: jsonBody(z.object({ ticket: z.string() })) },
  responses: {
    200: json(
      z.object({
        file: z.object({
          id: z.string(),
          folderId: z.string().nullable(),
          name: z.string(),
          mimeType: z.string(),
          sizeBytes: z.number(),
          checksum: z.string().nullable(),
          storageRevision: z.number(),
        }),
      }),
      "The file to open.",
    ),
    ...errorResponses,
  },
});

export const desktopRoutes = router()
  .openapi(openTicket, async (c) => {
    const { session } = c.var;
    if (session.deviceName || session.key)
      throw httpError(403, "BROWSER_REQUIRED", "Only a browser can do this.");
    const file = await findFileToOpen(
      actorOf(session),
      c.req.valid("json").fileId,
    );
    // Even while Locked is open. Not LOCKED, which would ask for the PIN.
    if (file.locked)
      throw httpError(
        403,
        "OPEN_IN_BROWSER",
        "Files in Locked open only in the browser.",
      );
    c.header("Cache-Control", "no-store");
    return c.json(
      sealOpenTicket({ userId: session.user.id, fileId: file.id }),
      200,
    );
  })
  .openapi(openFile, async (c) => {
    const { session } = c.var;
    const fileId = openTicketFileId(
      c.req.valid("json").ticket,
      session.user.id,
    );
    if (!fileId)
      throw httpError(
        403,
        "TICKET_INVALID",
        "This link has expired, was used already, or is for another account. Open the file from Staaash again.",
      );
    const file = await findFileToOpen(actorOf(session), fileId);
    // A device never opens Locked; it reads as missing to it.
    if (file.locked) throw new FilesError("FILE_NOT_FOUND");
    return c.json(
      {
        file: {
          id: file.id,
          folderId: file.folderId,
          name: file.originalName,
          mimeType: file.mimeType,
          sizeBytes: Number(file.sizeBytes),
          checksum: file.contentChecksum,
          storageRevision: file.storageRevision,
        },
      },
      200,
    );
  })
  .get("/api/desktop-app", requireUser, async (c) => {
    c.header("Cache-Control", "no-store");
    return c.redirect(await getDesktopReleaseUrl(), 302);
  });
