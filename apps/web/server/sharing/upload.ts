import { createHash } from "node:crypto";
import type { Readable } from "node:stream";

import { buildSafeRenamedFileName } from "@staaash/config/file-names";
import { getDb } from "@staaash/db/client";
import { StorageMutationConflictError } from "@staaash/db/storage-mutations";

import { FilesError } from "@/server/files/errors";
import { filesService } from "@/server/files/service";
import {
  normalizeFileName,
  normalizeFolderName,
} from "@/server/files/storage-layout";
import type { FilesActor } from "@/server/files/types";
import { UploadAdmissionError } from "@/server/uploads/admission";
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
// checksum, journal and storage limit. The visitor never picks the final file
// name, and an upload only link never lets them read anything back.

type LinkAccess = { token: string; shareAccessCookieValue: string | null };

const MAX_SENDER_NAME_LENGTH = 80;

// The usual text tells the reader to free their own space; a visitor cannot.
const OWNER_STORAGE_FULL =
  "The person who shared this link is out of storage. Let them know.";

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
  const { isOwner, isAdmin } = await getDb()
    .selectFrom("User")
    .select(["isOwner", "isAdmin"])
    .where("id", "=", share.createdByUserId)
    .executeTakeFirstOrThrow();
  return {
    actorUserId: share.createdByUserId,
    actorRole: isOwner ? "owner" : isAdmin ? "admin" : "member",
  };
};

/** The visitor sends the key; mixing in the link keeps it to that link. */
const linkKey = (shareId: string, idempotencyKey: string, part: string) =>
  createHash("sha256")
    .update(`upload-link:${shareId}:${idempotencyKey}:${part}`)
    .digest("hex");

/** True when this key made the folder, false when another sender has the name. */
const createFolderAs = async (
  actor: FilesActor,
  parentId: string,
  name: string,
  idempotencyKey: string,
): Promise<boolean> => {
  try {
    await filesService.createFolder({
      ...actor,
      parentId,
      name,
      idempotencyKey,
    });
    return true;
  } catch (error) {
    // The first try is still making it: the visitor's retry asks later.
    if (
      error instanceof StorageMutationConflictError &&
      error.code === "STORAGE_MUTATION_RECOVERING"
    )
      throw new UploadAdmissionError("UPLOAD_ADMISSION_BUSY");
    if (!(error instanceof FilesError && error.code === "FOLDER_NAME_CONFLICT"))
      throw error;
  }
  // The same key's first try made it after this one looked: asking again
  // gets that folder back from the journal.
  const madeBySameKey = await getDb()
    .selectFrom("StorageMutation")
    .select("id")
    .where("idempotencyKey", "=", idempotencyKey)
    .executeTakeFirst();
  return madeBySameKey
    ? createFolderAs(actor, parentId, name, idempotencyKey)
    : false;
};

/**
 * A sent folder never merges into one already there. Each top folder is
 * created here under a free name, so a sender racing another for the same
 * name gets the next one instead of sharing it. Every name tried has its own
 * key, so a retried request gets back the folder the first try made instead
 * of taking the next free name, even while that first try still runs.
 */
const createTopFolders = async (
  actor: FilesActor,
  parentId: string,
  paths: string[],
  folderKey: (name: string) => string,
) => {
  const tried = new Set<string>();
  const freeNames = new Map<string, string>();
  for (const top of new Set(paths.map((path) => path.split("/")[0] ?? ""))) {
    const wanted = normalizeFolderName(top);
    for (;;) {
      const name = buildSafeRenamedFileName(wanted, tried, {
        keepExtension: false,
      });
      tried.add(name.toLowerCase());
      const key = folderKey(`${parentId}/${name.toLowerCase()}`);
      if (await createFolderAs(actor, parentId, name, key)) {
        freeNames.set(top, name);
        break;
      }
    }
  }
  return paths.map((path) => {
    const [top = "", ...rest] = path.split("/");
    return [freeNames.get(top)!, ...rest].join("/");
  });
};

/**
 * The folder a visitor's files go to: the link's folder or the one they have
 * open inside it, or a folder named after the sender in there. Sent folders
 * get created there.
 */
export const prepareVisitorUpload = async ({
  senderName,
  folderId: into,
  paths,
  idempotencyKey,
  ...link
}: LinkAccess & {
  senderName?: string | null;
  folderId?: string;
  paths: string[];
  idempotencyKey: string;
}) => {
  const { share, targetFolder } = await sharingService.resolveUploadTarget({
    ...link,
    folderId: into,
  });
  const name = share.senderName === "off" ? null : cleanSenderName(senderName);
  if (share.senderName === "required" && !name)
    throw new ShareError("SHARE_SENDER_NAME_REQUIRED");
  const actor = await ownerActor(share);

  const folderId = name
    ? (
        await filesService.ensureFolderPaths({
          ...actor,
          parentId: targetFolder.id,
          paths: [name],
        })
      ).folders[0]!.folderId
    : targetFolder.id;
  if (paths.length === 0) return { folderId, folders: [] };

  const renamed = await createTopFolders(actor, folderId, paths, (part) =>
    linkKey(share.id, idempotencyKey, `prepare:${part}`),
  );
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
  idempotencyKey,
  ...link
}: LinkAccess & {
  folderId: string;
  originalName: string;
  mimeType: string;
  totalSizeBytes: number;
  clientModifiedAt: Date | null;
  idempotencyKey: string;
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
    idempotencyKey: linkKey(share.id, idempotencyKey, "start"),
  }).catch((error: unknown) => {
    if (
      error instanceof UploadAdmissionError &&
      error.code === "USER_STORAGE_QUOTA_EXCEEDED"
    ) {
      throw new UploadAdmissionError(error.code, undefined, OWNER_STORAGE_FULL);
    }
    throw error;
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
  const sent = await getDb()
    .selectFrom("UploadSession")
    .select(["originalName", "folderId"])
    .where("id", "=", id)
    .where("ownerUserId", "=", share.createdByUserId)
    .where("shareLinkId", "=", share.id)
    .executeTakeFirst();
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
