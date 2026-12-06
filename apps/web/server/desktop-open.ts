import { createHmac, timingSafeEqual } from "node:crypto";

import { getPrisma } from "@staaash/db/client";

import { canAccessPrivateNamespace, isLockedClosed } from "@/server/access";
import { FilesError } from "@/server/files/errors";
import type { FilesActor } from "@/server/files/types";
import { getAuthSecretSync } from "@/server/settings";

/** Long enough for the browser to start the desktop app, too short to reuse later. */
const OPEN_TICKET_TTL_MS = 2 * 60 * 1000;

type Ticket = { userId: string; fileId: string; expiresAt: number };

const sign = (payload: string) =>
  createHmac("sha256", getAuthSecretSync())
    .update(":desktop-open:")
    .update(payload)
    .digest("base64url");

/**
 * A ticket only the person's own Staaash page can ask for. The desktop app
 * opens a file only with one, so another website's staaash:// link can't
 * make it open anything.
 */
export const sealOpenTicket = (
  { userId, fileId }: Omit<Ticket, "expiresAt">,
  now = Date.now(),
) => {
  const expiresAt = now + OPEN_TICKET_TTL_MS;
  const payload = Buffer.from(
    JSON.stringify({ userId, fileId, expiresAt } satisfies Ticket),
  ).toString("base64url");
  return { ticket: `${payload}.${sign(payload)}`, expiresAt };
};

/** The file id the ticket names, when it is genuine, current and this user's. */
export const openTicketFileId = (
  ticket: string,
  userId: string,
  now = Date.now(),
) => {
  const [payload = "", signature = ""] = ticket.split(".");
  const expected = Buffer.from(sign(payload));
  const actual = Buffer.from(signature);
  if (
    !payload ||
    expected.length !== actual.length ||
    !timingSafeEqual(expected, actual)
  )
    return null;
  const parsed = JSON.parse(
    Buffer.from(payload, "base64url").toString(),
  ) as Ticket;
  return parsed.userId === userId && parsed.expiresAt > now
    ? parsed.fileId
    : null;
};

/** The person's own file, outside Trash, for opening on a computer. */
export const findFileToOpen = async (actor: FilesActor, fileId: string) => {
  const file = await getPrisma().file.findFirst({
    where: { id: fileId, deletedAt: null },
    select: {
      id: true,
      ownerUserId: true,
      folderId: true,
      originalName: true,
      mimeType: true,
      sizeBytes: true,
      contentChecksum: true,
      storageRevision: true,
      folder: { select: { locked: true } },
    },
  });
  if (
    !file ||
    !canAccessPrivateNamespace({
      ...actor,
      namespaceOwnerUserId: file.ownerUserId,
    })
  )
    throw new FilesError("FILE_NOT_FOUND");
  const locked = file.folder?.locked ?? false;
  // A device never opens Locked; it reads as missing to it.
  if (isLockedClosed(actor, { locked })) throw new FilesError("LOCKED");
  return { ...file, locked };
};
