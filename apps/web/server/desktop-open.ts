import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";

import { getDb } from "@staaash/db/client";

import { canAccessPrivateNamespace } from "@/server/access";
import { FilesError } from "@/server/files/errors";
import type { FilesActor } from "@/server/files/types";
import { getAuthSecretSync } from "@/server/settings";

/** Long enough for the browser to start the desktop app, too short to reuse later. */
const OPEN_TICKET_TTL_MS = 2 * 60 * 1000;

type Ticket = {
  userId: string;
  fileId: string;
  expiresAt: number;
  /** Tells two tickets for the same file apart. */
  nonce: string;
};

/** Tickets already used, until they expire. One server process serves the drive. */
const used = new Map<string, number>();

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
  { userId, fileId }: Pick<Ticket, "userId" | "fileId">,
  now = Date.now(),
) => {
  const expiresAt = now + OPEN_TICKET_TTL_MS;
  const payload = Buffer.from(
    JSON.stringify({
      userId,
      fileId,
      expiresAt,
      nonce: randomUUID(),
    } satisfies Ticket),
  ).toString("base64url");
  return { ticket: `${payload}.${sign(payload)}`, expiresAt };
};

/**
 * The file id the ticket names, when it is genuine, current, this user's,
 * and not used before. A link copied out of the browser's history can't open
 * the file again.
 */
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
  if (parsed.userId !== userId || parsed.expiresAt <= now) return null;
  for (const [seen, expiresAt] of used) if (expiresAt <= now) used.delete(seen);
  if (used.has(payload)) return null;
  used.set(payload, parsed.expiresAt);
  return parsed.fileId;
};

/** The person's own file, outside Trash, for opening on a computer. */
export const findFileToOpen = async (actor: FilesActor, fileId: string) => {
  const file = await getDb()
    .selectFrom("File")
    .leftJoin("Folder", "Folder.id", "File.folderId")
    .select([
      "File.id",
      "File.ownerUserId",
      "File.folderId",
      "File.originalName",
      "File.mimeType",
      "File.sizeBytes",
      "File.contentChecksum",
      "File.storageRevision",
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
  )
    throw new FilesError("FILE_NOT_FOUND");
  return { ...file, locked: file.locked ?? false };
};
