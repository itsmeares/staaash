import type { Readable } from "node:stream";

import { buildSafeRenamedFileName } from "@staaash/config/file-names";
import { getPrisma } from "@staaash/db/client";

import { FilesError } from "@/server/files/errors";
import { prismaFilesRepository } from "@/server/files/repository";
import { filesService } from "@/server/files/service";
import {
  normalizeFileName,
  normalizeFolderName,
} from "@/server/files/storage-layout";
import type { FilesActor } from "@/server/files/types";
import { writeUploadChunk } from "@/server/uploads/chunk-upload";
import { completeResumableUpload } from "@/server/uploads/complete";
import {
  cancelAndCleanupResumableSession,
  createResumableSession,
  findActiveResumableSession,
} from "@/server/uploads/session-service";

import { ShareError } from "./errors";
import { sharingService } from "./service";
import type { StoredShareLink } from "./types";

// A visitor's upload runs as the link owner's own upload: same staging,
// checksum, journal and storage limit. The visitor never names the folder
// or the final file name, and never reads anything back.

type LinkAccess = { token: string; shareAccessCookieValue: string | null };

const MAX_SENDER_NAME_LENGTH = 80;

/** One folder name from what a visitor typed, or null. */
const cleanSenderName = (value: string | null | undefined) =>
  (value ?? "")
    .replace(/[/\\]/g, "-")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^\.+/, "")
    .slice(0, MAX_SENDER_NAME_LENGTH)
    .trim() || null;

const ownerActor = async (share: StoredShareLink): Promise<FilesActor> => {
  const { isOwner, isAdmin } = await getPrisma().user.findUniqueOrThrow({
    where: { id: share.createdByUserId },
    select: { isOwner: true, isAdmin: true },
  });
  return {
    actorUserId: share.createdByUserId,
    actorRole: isOwner ? "owner" : isAdmin ? "admin" : "member",
  };
};

/**
 * A sent folder never merges into one already there. Each top folder is
 * created here under a free name, so a sender racing another for the same
 * name gets the next one instead of sharing it.
 */
const createTopFolders = async (
  actor: FilesActor,
  parentId: string,
  paths: string[],
) => {
  const [folders, files] = await Promise.all([
    prismaFilesRepository.listChildFolders(actor.actorUserId, parentId, {
      includeDeleted: false,
    }),
    prismaFilesRepository.listChildFiles(actor.actorUserId, parentId, {
      includeDeleted: false,
    }),
  ]);
  const taken = new Set(
    [...folders, ...files].map(({ name }) => name.toLowerCase()),
  );
  const freeNames = new Map<string, string>();
  for (const top of new Set(paths.map((path) => path.split("/")[0] ?? ""))) {
    const wanted = normalizeFolderName(top);
    for (;;) {
      const free = taken.has(wanted.toLowerCase())
        ? buildSafeRenamedFileName(wanted, taken, { keepExtension: false })
        : wanted;
      taken.add(free.toLowerCase());
      try {
        await filesService.createFolder({ ...actor, parentId, name: free });
        freeNames.set(top, free);
        break;
      } catch (error) {
        if (!(
          error instanceof FilesError && error.code === "FOLDER_NAME_CONFLICT"
        ))
          throw error;
      }
    }
  }
  return paths.map((path) => {
    const [top = "", ...rest] = path.split("/");
    return [freeNames.get(top)!, ...rest].join("/");
  });
};

/**
 * The folder a visitor's files go to: the link's folder, or a folder named
 * after the sender inside it. Sent folders get created there.
 */
export const prepareVisitorUpload = async ({
  senderName,
  paths,
  ...link
}: LinkAccess & { senderName?: string | null; paths: string[] }) => {
  const { share, rootFolder } = await sharingService.resolveUploadTarget(link);
  const name = share.senderName === "off" ? null : cleanSenderName(senderName);
  if (share.senderName === "required" && !name)
    throw new ShareError("SHARE_SENDER_NAME_REQUIRED");
  const actor = await ownerActor(share);

  const folderId = name
    ? (
        await filesService.ensureFolderPaths({
          ...actor,
          parentId: rootFolder.id,
          paths: [name],
        })
      ).folders[0]!.folderId
    : rootFolder.id;
  if (paths.length === 0) return { folderId, folders: [] };

  const renamed = await createTopFolders(actor, folderId, paths);
  const { folders } = await filesService.ensureFolderPaths({
    ...actor,
    parentId: folderId,
    paths: renamed,
  });
  const created = new Map(folders.map((folder) => [folder.path, folder]));
  return {
    folderId,
    folders: paths.map((path, index) => ({
      path,
      folderId: created.get(renamed[index]!)!.folderId,
    })),
  };
};

export const startVisitorUpload = async ({
  folderId,
  originalName,
  mimeType,
  totalSizeBytes,
  clientModifiedAt,
  ...link
}: LinkAccess & {
  folderId: string;
  originalName: string;
  mimeType: string;
  totalSizeBytes: number;
  clientModifiedAt: Date | null;
}) => {
  const { share, targetFolder } = await sharingService.resolveUploadTarget({
    ...link,
    folderId,
  });
  normalizeFileName(originalName);
  return createResumableSession({
    ownerUserId: share.createdByUserId,
    folderId: targetFolder.id,
    originalName,
    mimeType,
    totalSizeBytes,
    expectedChecksum: null,
    conflictStrategy: "safeRename",
    clientModifiedAt,
    shareLinkId: share.id,
  });
};

const findVisitorSession = async (
  share: StoredShareLink,
  id: string,
  includeCompletedChunks: boolean,
) => {
  const session = await findActiveResumableSession(
    id,
    share.createdByUserId,
    includeCompletedChunks,
  );
  if (session?.shareLinkId !== share.id)
    throw new ShareError("SHARE_NOT_FOUND");
  return session;
};

export const writeVisitorChunk = async ({
  id,
  request,
  body,
  ...link
}: LinkAccess & { id: string; request: Request; body?: Readable }) => {
  const { share } = await sharingService.resolveUploadTarget(link);
  return writeUploadChunk({
    request,
    body,
    uploadSession: await findVisitorSession(share, id, false),
    ownerUserId: share.createdByUserId,
  });
};

export const cancelVisitorUpload = async ({
  id,
  ...link
}: LinkAccess & { id: string }) => {
  const { share } = await sharingService.resolveUploadTarget(link);
  const session = await findVisitorSession(share, id, false);
  await cancelAndCleanupResumableSession({
    id,
    ownerUserId: share.createdByUserId,
    tmpPath: session.tmpPath,
  });
};

/**
 * Commits a visitor's upload. The answer names only what the visitor sent,
 * not the name the file got, so it never shows what was already there.
 */
export const completeVisitorUpload = async ({
  id,
  body,
  ...link
}: LinkAccess & { id: string; body: unknown }) => {
  const { share } = await sharingService.resolveUploadTarget(link);
  const sent = await getPrisma().uploadSession.findFirst({
    where: { id, ownerUserId: share.createdByUserId, shareLinkId: share.id },
    select: { originalName: true, folderId: true },
  });
  if (!sent) throw new ShareError("SHARE_NOT_FOUND");
  // The owner may have moved the folder out of the link since the upload began.
  await sharingService.resolveUploadTarget({
    ...link,
    folderId: sent.folderId ?? undefined,
  });
  const response = await completeResumableUpload({
    body,
    actor: await ownerActor(share),
    id,
  });
  if (response.ok)
    return Response.json({ name: sent.originalName }, { status: 201 });
  const { error, code } = (await response.json().catch(() => ({}))) as {
    error?: string;
    code?: string;
  };
  const retryAfter = response.headers.get("retry-after");
  return Response.json(
    { error: error ?? "Upload failed.", ...(code ? { code } : {}) },
    {
      status: response.status,
      headers: retryAfter ? { "retry-after": retryAfter } : undefined,
    },
  );
};
