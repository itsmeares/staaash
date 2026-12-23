import {
  requiredPasswordChangeInputSchema,
  type temporaryPasswordInputSchema,
} from "../../server/auth/schema";
import { z } from "zod";
import { buildSafeRenamedFileName } from "@staaash/config/file-names";
import {
  resolveUploadMimeType,
  resolveViewerKind,
} from "@staaash/config/media-types";
import {
  type State,
  type File,
  type Folder,
  PreviewError,
  assertContent,
  fileOf,
  folderOf,
  isDeleted,
  assertRoom,
  password,
  requireUser,
  rootOf,
  timestamp,
  changedAt,
  within,
  publicFile,
  publicFolder,
} from "./state";
import { assertLockedOpen, lockedRootOf } from "./locked";

export const nameSchema = z
  .string()
  .trim()
  .min(1, "Enter a name.")
  .max(255, "Use a shorter name.")
  .refine(
    (name) =>
      !Array.from({ length: 32 }, (_, i) => String.fromCharCode(i)).some(
        (char) => name.includes(char),
      ) &&
      !/[\\/]/.test(name) &&
      name !== "." &&
      name !== "..",
    "Use a name without path separators.",
  );
export function owned<T extends File | Folder>(state: State, item: T) {
  if (item.ownerUserId !== requireUser(state).id)
    throw new PreviewError(404, "Item not found.");
  return item;
}
export function destination(state: State, id: string) {
  const folder = owned(state, folderOf(state, id));
  if (isDeleted(state, folder))
    throw new PreviewError(
      404,
      "That folder does not exist.",
      "FOLDER_NOT_FOUND",
    );
  return folder;
}
function availableName(
  state: State,
  parentId: string,
  name: string,
  except?: string,
) {
  if (
    [
      ...state.files.filter((f) => f.folderId === parentId),
      ...state.folders.filter((f) => f.parentId === parentId),
    ].some((i) => i.id !== except && !isDeleted(state, i) && i.name === name)
  )
    throw new PreviewError(
      409,
      "An item with that name already exists.",
      "NAME_CONFLICT",
    );
}
export function createFolder(state: State, parentId: string, name: string) {
  const parent = destination(state, parentId);
  assertLockedOpen(state, parent);
  name = nameSchema.parse(name);
  availableName(state, parent.id, name);
  const folder: Folder = {
    id: crypto.randomUUID(),
    ownerUserId: parent.ownerUserId,
    ownerStorageId: parent.ownerStorageId,
    parentId: parent.id,
    name,
    isFilesRoot: false,
    locked: parent.locked ?? false,
    deletedAt: null,
    createdAt: changedAt(state),
    updatedAt: changedAt(state),
    modifiedAt: changedAt(state),
    storageRevision: 1,
    favorite: false,
    pinned: false,
    color: null,
    icon: null,
  };
  state.folders.push(folder);
  return folder;
}
const parentOf = (item: File | Folder) =>
  "folderId" in item ? item.folderId : item.parentId;
function setParent(item: File | Folder, id: string) {
  if ("folderId" in item) item.folderId = id;
  else item.parentId = id;
}
function renameItem(
  state: State,
  item: File | Folder,
  body: Record<string, unknown>,
) {
  const name = nameSchema.parse(body.name);
  availableName(state, parentOf(item)!, name, item.id);
  item.name = name;
}
function moveItem(
  state: State,
  item: File | Folder,
  body: Record<string, unknown>,
) {
  const target = destination(
    state,
    z.string().parse(body.destinationFolderId ?? rootOf(state).id),
  );
  if (!("mimeType" in item) && within(state, target.id, item.id))
    throw new PreviewError(409, "A folder cannot move inside itself.");
  // Moving into Locked's top folder needs no PIN; anything else in Locked does.
  if (!target.isLockedRoot) assertLockedOpen(state, target);
  if (target.isLockedRoot) {
    // Like the server, a taken name in Locked gets " (1)" instead of a refusal.
    item.name = buildSafeRenamedFileName(
      item.name,
      [
        ...state.files.filter((f) => f.folderId === target.id),
        ...state.folders.filter((f) => f.parentId === target.id),
      ]
        .filter((i) => i.id !== item.id && !isDeleted(state, i))
        .map((i) => i.name),
      { keepExtension: "mimeType" in item },
    );
  }
  availableName(state, target.id, item.name, item.id);
  setParent(item, target.id);
  markLocked(state, item, target.locked ?? false);
  if (item.locked) forgetLocked(state);
}
/** Like the server, Locked keeps no share links, favorites, or pins. */
function forgetLocked(state: State) {
  const locked = [...state.files, ...state.folders].filter((i) => i.locked);
  const ids = new Set(locked.map((i) => i.id));
  state.shares = state.shares.filter((share) => !ids.has(share.targetId));
  for (const item of locked) {
    item.favorite = false;
    item.pinned = false;
  }
}
/** Like the server's trigger: an item and everything in it share Locked's mark. */
function markLocked(state: State, item: File | Folder, locked: boolean) {
  item.locked = locked;
  if ("mimeType" in item) return;
  for (const child of [
    ...state.files.filter((f) => f.folderId === item.id),
    ...state.folders.filter((f) => f.parentId === item.id),
  ])
    markLocked(state, child, locked);
}
function restoreItem(state: State, item: File | Folder) {
  const parent = parentOf(item);
  if (!parent || isDeleted(state, folderOf(state, parent)))
    setParent(item, item.locked ? lockedRootOf(state).id : rootOf(state).id);
  availableName(state, parentOf(item)!, item.name, item.id);
  item.deletedAt = null;
}
function favoriteItem(
  _state: State,
  item: File | Folder,
  body: Record<string, unknown>,
) {
  const change = z
    .union([
      z.object({ isFavorite: z.boolean() }),
      z.object({ quickAccessPinned: z.boolean() }),
    ])
    .parse(body);
  if ("isFavorite" in change) item.favorite = change.isFavorite;
  if ("quickAccessPinned" in change) {
    item.pinned = change.quickAccessPinned;
    item.favorite ||= item.pinned;
  }
  if (!item.favorite) item.pinned = false;
  return {
    kind: "mimeType" in item ? "file" : "folder",
    id: item.id,
    isFavorite: item.favorite,
    quickAccessPinnedAt: item.pinned ? timestamp : null,
  };
}
function deleteItem(state: State, item: File | Folder) {
  if (!item.deletedAt)
    throw new PreviewError(409, "Move the item to Trash first.");
  const folders =
    "mimeType" in item
      ? []
      : state.folders.filter((folder) => within(state, folder.id, item.id));
  const folderIds = new Set(folders.map((folder) => folder.id));
  const ids = new Set([
    item.id,
    ...folderIds,
    ...state.files
      .filter((file) => folderIds.has(file.folderId!))
      .map((file) => file.id),
  ]);
  state.files = state.files.filter((file) => !ids.has(file.id));
  state.folders = state.folders.filter((folder) => !ids.has(folder.id));
  // Like the server, versions go with their file.
  for (const id of ids) {
    state.blobs.delete(id);
    state.versions.delete(id);
  }
  state.shares = state.shares.filter((share) => !ids.has(share.targetId));
  return { deletedFileId: item.id };
}
const actions: Record<
  string,
  (
    state: State,
    item: File | Folder,
    body: Record<string, unknown>,
  ) => object | void
> = {
  rename: renameItem,
  move: moveItem,
  restore: restoreItem,
  favorite: favoriteItem,
  delete: deleteItem,
  trash: (state, item) => {
    item.deletedAt = changedAt(state);
  },
};
function mutableItem(state: State, kind: string, id: string) {
  const item = owned(
    state,
    kind === "files" ? fileOf(state, id) : folderOf(state, id),
  );
  if ("isFilesRoot" in item && (item.isFilesRoot || item.isLockedRoot))
    throw new PreviewError(409, "The Files root cannot be changed.");
  return item;
}
export function changeItem(
  state: State,
  kind: string,
  id: string,
  action: string,
  body: Record<string, unknown>,
) {
  const item = mutableItem(state, kind, id);
  assertLockedOpen(state, item);
  if (action === "opened") return { file: item };
  const apply = Object.hasOwn(actions, action) ? actions[action] : undefined;
  if (!apply) throw new PreviewError(404, "Unknown sample action.");
  if ("mimeType" in item && ["rename", "move"].includes(action))
    assertContent(item);
  const result = apply(state, item, body);
  item.updatedAt = changedAt(state);
  if (kind === "folders" && ["rename", "move"].includes(action))
    item.modifiedAt = item.updatedAt;
  item.storageRevision = (item.storageRevision ?? 1) + 1;
  if (result) return result;
  return "mimeType" in item
    ? { file: publicFile(item) }
    : { folder: publicFolder(item) };
}
export type UploadConflict = {
  conflictStrategy?: "fail" | "safeRename" | "replace";
  ifFileId?: string;
  ifRevision?: number;
  editSession?: string;
};
export const siblingsOf = (state: State, parentId: string) =>
  [
    ...state.files.filter((f) => f.folderId === parentId),
    ...state.folders.filter((f) => f.parentId === parentId),
  ].filter((i) => !isDeleted(state, i));
/** Names an upload would clash with in the folder, like the server's check. */
export function nameConflicts(state: State, folderId: string, names: string[]) {
  const siblings = siblingsOf(state, destination(state, folderId).id);
  return names.flatMap((name) => {
    const item = siblings.find((i) => i.name === name);
    if (!item) return [];
    const kind = "mimeType" in item ? ("file" as const) : ("folder" as const);
    const lostContent =
      "mimeType" in item && item.contentMissing
        ? { sizeBytes: item.sizeBytes, checksum: "sample" }
        : null;
    return [
      {
        name,
        kind,
        id: item.id,
        storageRevision: item.storageRevision ?? 0,
        lostContent,
      },
    ];
  });
}
/** Like the server: one editor sitting saves over one version per half hour. */
const sittingCovers = (
  editSession: string | undefined,
  newest: { editSessionId?: string; replacedAt: string } | undefined,
  now: string,
) => {
  if (!editSession || newest?.editSessionId !== editSession) return false;
  return Date.parse(now) - Date.parse(newest.replacedAt) < 30 * 60_000;
};
/** Like the server: the replaced content becomes an older version. */
function replaceFile(
  state: State,
  existing: File,
  mimeType: string,
  bytes: Uint8Array<ArrayBuffer>,
  conflict: UploadConflict,
) {
  if (
    (conflict.ifFileId !== undefined && conflict.ifFileId !== existing.id) ||
    (conflict.ifRevision !== undefined &&
      conflict.ifRevision !== (existing.storageRevision ?? 0))
  )
    throw new PreviewError(
      409,
      "This file changed since it was read.",
      "REVISION_MISMATCH",
      // Like the server: where the file is now, for a copy of the edit.
      { parentId: existing.folderId ?? null },
    );
  const now = changedAt(state);
  const versions = state.versions.get(existing.id) ?? [];
  // Like the server: the first version of a sitting is kept.
  const { editSession } = conflict;
  if (!existing.contentMissing && !sittingCovers(editSession, versions[0], now))
    state.versions.set(existing.id, [
      {
        id: crypto.randomUUID(),
        mimeType: existing.mimeType,
        sizeBytes: existing.sizeBytes,
        savedAt: existing.modifiedAt,
        replacedAt: now,
        ...(editSession && {
          editSessionId: editSession,
          keptUntilDeleted: !versions.some((item) => item.keptUntilDeleted),
        }),
      },
      ...versions,
    ]);
  existing.contentMissing = false;
  existing.mimeType = mimeType;
  existing.viewerKind = resolveViewerKind(mimeType, existing.name);
  existing.sizeBytes = bytes.byteLength;
  existing.updatedAt = now;
  existing.clientModifiedAt = now;
  existing.modifiedAt = now;
  existing.storageRevision = (existing.storageRevision ?? 0) + 1;
  state.blobs.set(existing.id, bytes);
  return existing;
}
/** Like the server's save: this file at this revision, or nothing. */
export function saveContent(
  state: State,
  file: File,
  bytes: Uint8Array<ArrayBuffer>,
  ifRevision: number,
  editSession?: string,
) {
  if (isDeleted(state, file)) throw new PreviewError(404, "File is in Trash.");
  assertLockedOpen(state, file);
  assertRoom(state, [bytes.byteLength]);
  return replaceFile(state, file, file.mimeType, bytes, {
    ifFileId: file.id,
    ifRevision,
    editSession,
  });
}
export function addFile(
  state: State,
  folderId: string,
  name: string,
  mimeType: string,
  bytes: Uint8Array<ArrayBuffer>,
  conflict: UploadConflict = {},
) {
  const folder = destination(state, folderId);
  assertLockedOpen(state, folder);
  assertRoom(state, [bytes.byteLength]);
  name = nameSchema.parse(name);
  mimeType = resolveUploadMimeType(mimeType, name);
  const taken = siblingsOf(state, folder.id).find((i) => i.name === name);
  // The server compares checksums; samples settle for the same size.
  const repairs = (file: File) =>
    file.contentMissing && file.sizeBytes === bytes.byteLength;
  if (
    taken &&
    "mimeType" in taken &&
    (conflict.conflictStrategy === "replace" || repairs(taken))
  )
    return replaceFile(state, taken, mimeType, bytes, conflict);
  if (
    conflict.conflictStrategy === "safeRename" ||
    conflict.conflictStrategy === "replace"
  )
    name = buildSafeRenamedFileName(
      name,
      siblingsOf(state, folder.id).map((i) => i.name),
      { keepExtension: true },
    );
  availableName(state, folder.id, name);
  if (state.scenario === "error")
    throw new PreviewError(
      503,
      "Sample upload failed. Choose another preview scenario.",
    );
  const file: File = {
    id: crypto.randomUUID(),
    name,
    mimeType,
    viewerKind: resolveViewerKind(mimeType, name),
    sizeBytes: bytes.byteLength,
    folderId: folder.id,
    locked: folder.locked ?? false,
    ownerUserId: folder.ownerUserId,
    ownerStorageId: folder.ownerStorageId,
    asset: "",
    favorite: false,
    pinned: false,
    deletedAt: null,
    createdAt: changedAt(state),
    updatedAt: changedAt(state),
    modifiedAt: changedAt(state),
    storageRevision: 1,
  };
  state.files.push(file);
  state.blobs.set(file.id, bytes);
  return file;
}
export function checkPassword(value: unknown, expected = password) {
  if (value !== expected)
    throw new PreviewError(
      401,
      "Use the sample password shown on the preview controls page.",
    );
}

export function sampleTemporaryPassword(
  body: z.infer<typeof temporaryPasswordInputSchema>,
) {
  if (body.generateTemporaryPassword) return password;
  const values = requiredPasswordChangeInputSchema.parse({
    password: body.temporaryPassword,
    confirmPassword: body.confirmTemporaryPassword,
  });
  if (values.password !== values.confirmPassword)
    throw new PreviewError(400, "Passwords do not match.");
  return values.password;
}
