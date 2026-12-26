import { needsPhotoPreview } from "@staaash/config/media-types";
import { jsonBody } from "./request";
import {
  isPublicShareFileNativeViewSafe,
  isPublicShareMimeSafeInline,
  applyPublicShareContentPolicy,
} from "../../server/media/public-share-content-policy";
import { SHARE_DEFAULT_LIFETIME_MS } from "../../server/sharing/types";
import { unavailableHtml } from "../../server/sharing/unavailable-page";
import type { Hono } from "hono";
import { z } from "zod";
import type { PreviewEnv } from "./state";
import {
  type File,
  type State,
  type Share,
  PreviewError,
  fileOf,
  folderOf,
  isDeleted,
  publicFile,
  publicFolder,
  requireUser,
  sizeOf,
  changedAt,
  assertFolderReadable,
  within,
  previewStatus,
  viewLink,
} from "./state";
import { byteResponse, sampleBytes } from "./media";
import { owned } from "./mutations";
import { shareStatus, shareView } from "./views";

// Like the server: such a photo shows the JPEG the worker made, once it is ready.
function photoPreview(state: State, file: File) {
  if (!needsPhotoPreview(file)) return null;
  const status = previewStatus(state, file.id);
  return status === "ready"
    ? { safeInlineMimeType: "image/jpeg" }
    : { safeInlineMimeType: null, previewComing: status !== "failed" };
}

function fileView(state: State, file: File) {
  const preview = photoPreview(state, file);
  return {
    nativeInline: isPublicShareFileNativeViewSafe(file, preview),
    previewComing: preview?.previewComing ?? false,
  };
}

function shareFailure(error: unknown) {
  if (!(error instanceof PreviewError) || error.status === 503) throw error;
  return {
    kind: "error" as const,
    error: { code: error.code, message: error.message },
  };
}
function shared(
  state: State,
  token: string,
  unlock = true,
  allowUpload = false,
) {
  const share = state.shares.find((s) => s.token === token);
  if (!share)
    throw new PreviewError(404, "Sample share not found.", "SHARE_INVALID");
  const status = shareStatus(state, share);
  const messages = {
    revoked: "This sample link was revoked.",
    expired: "This sample link expired.",
    "target-unavailable": "This sample item is unavailable.",
  };
  if (status !== "active")
    throw new PreviewError(404, messages[status], "SHARE_INVALID");
  assertFolderReadable(state, share.targetId);
  // Like the server, nothing in an upload link's folder is readable.
  if (share.access === "upload" && !allowUpload)
    throw new PreviewError(
      403,
      "This link only takes uploads.",
      "SHARE_ACCESS_DENIED",
    );
  if (unlock && share.password && !state.unlocked.has(token))
    throw new PreviewError(
      403,
      "Enter the sample link's password.",
      "SHARE_PASSWORD_REQUIRED",
    );
  return share;
}
/** An unlocked link that takes files, for its visitor routes. */
export function uploadLink(state: State, token: string) {
  const share = shared(state, token, true, true);
  if (share.access === "view")
    throw new PreviewError(403, "This link does not take uploads.");
  return share;
}
/** A share as its page sees it: still locked until its password is entered. */
function viewedShare(state: State, token: string, allowUpload = false) {
  const share = shared(state, token, false, allowUpload);
  return { share, locked: !!share.password && !state.unlocked.has(token) };
}
function nestedFile(state: State, share: Share, id: string) {
  const file = fileOf(state, id);
  if (
    isDeleted(state, file) ||
    (share.targetType === "file"
      ? file.id !== share.targetId
      : !within(state, file.folderId, share.targetId))
  )
    throw new PreviewError(404, "File is outside this sample share.");
  return file;
}
// Like the server: blank text clears, and a field left out stays as it is.
const text = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .transform((value) => value || null)
    .nullable()
    .optional();
const linkSettings = z
  .object({
    label: text(60),
    uploadTitle: text(120),
    uploadNote: text(1000),
    senderName: z.enum(["off", "optional", "required"]).optional(),
    uploadLimitBytes: z.number().int().positive().nullable().optional(),
  })
  .transform(
    (values) =>
      Object.fromEntries(
        Object.entries(values).filter(([, value]) => value !== undefined),
      ) as Partial<typeof values>,
  );
const access = z.enum(["view", "view_upload", "upload"]);
const defaultSenderName = (value: Share["access"]) =>
  value === "view_upload" ? ("off" as const) : ("optional" as const);
const shareSettings = (share: Share) => ({
  downloadDisabled: share.downloadDisabled,
  expiresAt: share.expiresAt,
});
const sharedFile = (file: File) => ({
  ...publicFile(file),
  inline: isPublicShareMimeSafeInline(file.mimeType),
});
const lockedView = {
  kind: "share",
  resolution: { kind: "locked" },
  nativeInline: false,
  previewComing: false,
  folderSizeBytes: 0,
};
function folderShareView(state: State, share: Share, folderId: string) {
  if (!within(state, folderId, share.targetId))
    throw new PreviewError(404, "Folder is outside this sample share.");
  const currentFolder = folderOf(state, folderId);
  if (isDeleted(state, currentFolder))
    throw new PreviewError(404, "Sample folder is in Trash.");
  const breadcrumbs = [];
  let parent: string | null = currentFolder.id;
  while (parent && within(state, parent, share.targetId)) {
    const folder = folderOf(state, parent);
    breadcrumbs.unshift({
      id: folder.id,
      name: folder.name,
      href:
        folder.id === share.targetId
          ? `/s/${share.token}`
          : `/s/${share.token}/f/${folder.id}`,
    });
    parent = folder.parentId;
  }
  return {
    kind: "share",
    resolution: {
      kind: "folder",
      share: {
        ...shareSettings(share),
        upload:
          share.access === "view_upload"
            ? { senderName: share.senderName, note: share.uploadNote }
            : null,
      },
      listing: {
        rootFolderId: share.targetId,
        currentFolder: { id: currentFolder.id, name: currentFolder.name },
        breadcrumbs,
        childFolders: state.folders
          .filter((f) => f.parentId === folderId && !isDeleted(state, f))
          .map(publicFolder),
        files: state.files
          .filter((f) => f.folderId === folderId && !isDeleted(state, f))
          .map(sharedFile),
      },
    },
    nativeInline: false,
    previewComing: false,
    folderSizeBytes: sizeOf(state, folderId),
  };
}
function updateLink(share: Share, body: unknown) {
  const { access: next = share.access, ...settings } = z
    .object({
      expiresAt: z.iso.datetime(),
      downloadDisabled: z.boolean(),
      access: access.optional(),
    })
    .parse(body);
  const link = linkSettings.parse(body);
  if (next !== share.access) {
    // Like the server, senders never see the folder at their address.
    if (share.access === "upload") share.token = crypto.randomUUID();
    if (share.senderName !== "required")
      share.senderName = defaultSenderName(next);
    share.access = next;
  }
  Object.assign(share, settings, link);
}
export function mountShares(app: Hono<PreviewEnv>) {
  app.post("/api/shares", async (c) => {
    const state = c.var.state;
    const raw = await jsonBody(c.req.raw);
    const body = z
      .object({
        mode: z.enum(["create", "add", "reissue"]).default("create"),
        access: access.default("view"),
        shareId: z.string().optional(),
        targetType: z.enum(["file", "folder"]).default("file"),
        fileId: z.string().optional(),
        folderId: z.string().optional(),
        expiresAt: z.iso.datetime().default("2036-10-29T12:00:00.000Z"),
        downloadDisabled: z.boolean().default(false),
        password: z.string().min(4).nullable().default(null),
      })
      .parse(raw);
    if (body.mode === "reissue") {
      const share = state.shares.find(
        (s) => s.id === body.shareId && s.ownerId === state.userId,
      );
      if (!share) throw new PreviewError(404, "Share not found.");
      const issuedAt = Date.now();
      if (Date.parse(share.expiresAt) <= issuedAt) {
        share.expiresAt = new Date(
          issuedAt + SHARE_DEFAULT_LIFETIME_MS,
        ).toISOString();
      }
      share.token = crypto.randomUUID();
      share.revokedAt = null;
      return c.json({
        share: shareView(state, share, c.var.site),
      });
    }
    const targetId = body.fileId ?? body.folderId;
    if (!targetId)
      throw new PreviewError(400, "Choose a sample item to share.");
    const item =
      body.targetType === "folder"
        ? folderOf(state, targetId)
        : fileOf(state, targetId);
    owned(state, item);
    if (body.access !== "view" && body.targetType !== "folder")
      throw new PreviewError(400, "Only a folder can take uploads.");
    if (item.locked || isDeleted(state, item))
      throw new PreviewError(
        410,
        "That shared item is currently unavailable.",
        "SHARE_TARGET_UNAVAILABLE",
      );
    // Like the server, `create` replaces the newest link and `add` keeps all.
    const existing =
      body.mode === "create"
        ? [...state.shares].reverse().find((s) => s.targetId === targetId)
        : undefined;
    const share: Share = {
      ...viewLink,
      senderName: defaultSenderName(body.access),
      ...linkSettings.parse(raw),
      access: body.access,
      id: existing?.id ?? crypto.randomUUID(),
      token: crypto.randomUUID(),
      ownerId: requireUser(state).id,
      targetType: body.targetType,
      targetId,
      password: body.password,
      downloadDisabled: body.downloadDisabled,
      expiresAt: body.expiresAt,
      revokedAt: null,
      createdAt: changedAt(state),
      updatedAt: changedAt(state),
    };
    state.shares = [...state.shares.filter((s) => s !== existing), share];
    return c.json({ share: shareView(state, share, c.var.site) }, 201);
  });
  app.post("/api/shares/:id/:action", async (c) => {
    const state = c.var.state;
    const share = state.shares.find(
      (s) => s.id === c.req.param("id") && s.ownerId === state.userId,
    );
    if (!share) throw new PreviewError(404, "Share not found.");
    const action = c.req.param("action");
    if (action === "revoke") share.revokedAt = changedAt(state);
    else if (action === "delete") {
      state.shares = state.shares.filter((s) => s !== share);
      return c.json({ ok: true });
    } else {
      const body = await jsonBody(c.req.raw);
      if (action === "update") {
        updateLink(share, body);
      } else if (action === "password") {
        const change = z
          .union([
            z.object({ password: z.string().trim().min(4).max(256) }),
            z.object({ clear: z.literal(true) }),
          ])
          .parse(body);
        share.password = "clear" in change ? null : change.password;
        state.unlocked.delete(share.token);
      } else throw new PreviewError(404, "Unknown share action.");
    }
    return c.json({
      share: shareView(state, share, c.var.site),
    });
  });
  app.get("/s/:token/view", (c) => {
    const state = c.var.state;
    try {
      const { share, locked } = viewedShare(state, c.req.param("token"), true);
      if (locked) return c.json(lockedView);
      if (share.access === "upload")
        return c.json({
          kind: "share",
          resolution: {
            kind: "upload",
            title: share.uploadTitle ?? folderOf(state, share.targetId).name,
            note: share.uploadNote,
            senderName: share.senderName,
            expiresAt: share.expiresAt,
          },
          nativeInline: false,
          previewComing: false,
          folderSizeBytes: 0,
        });
      if (share.targetType === "file")
        return c.json({
          kind: "share",
          resolution: {
            kind: "file",
            share: shareSettings(share),
            file: sharedFile(fileOf(state, share.targetId)),
          },
          ...fileView(state, fileOf(state, share.targetId)),
          folderSizeBytes: 0,
        });
      return c.json(
        folderShareView(
          state,
          share,
          c.req.query("folderId") ?? share.targetId,
        ),
      );
    } catch (error) {
      return c.json(shareFailure(error));
    }
  });
  app.post("/s/:token/unlock", async (c) => {
    const state = c.var.state;
    const share = shared(state, c.req.param("token"), false, true);
    const body = z
      .object({ password: z.string() })
      .parse(await jsonBody(c.req.raw));
    if (body.password !== share.password)
      throw new PreviewError(403, "Incorrect sample password.");
    state.unlocked.add(share.token);
    return c.json({ ok: true });
  });
  app.get("/s/:token/view/files/:id", (c) => {
    const state = c.var.state;
    try {
      const { share, locked } = viewedShare(state, c.req.param("token"));
      if (locked) return c.json(lockedView);
      const file = nestedFile(state, share, c.req.param("id"));
      return c.json(
        folderShareView(state, share, file.folderId ?? share.targetId),
      );
    } catch (error) {
      return c.json(shareFailure(error));
    }
  });
  app.get("/s/:token/storage-unavailable", (c) => {
    try {
      shared(c.var.state, c.req.param("token"));
    } catch (error) {
      if (!(error instanceof PreviewError) || error.status !== 503) throw error;
      return c.html(unavailableHtml, 503, { "Retry-After": "10" });
    }
    return c.redirect(`/s/${c.req.param("token")}`, 307);
  });
  app.get("/s/:token/archive", async (c) => {
    const { state } = c.var;
    const share = shared(state, c.req.param("token"));
    if (share.targetType !== "folder")
      throw new PreviewError(404, "This sample share is not a folder.");
    if (share.downloadDisabled)
      throw new PreviewError(
        403,
        "Downloads are disabled for this sample link.",
      );
    const folder = folderOf(state, c.req.query("folderId") ?? share.targetId);
    if (isDeleted(state, folder) || !within(state, folder.id, share.targetId))
      throw new PreviewError(404, "Folder is outside this sample share.");
    return byteResponse(
      await c.var.assets.bytes("sample.zip"),
      "application/zip",
      c.req.raw,
      `${folder.name}.zip`,
    );
  });
  for (const path of [
    "/s/:token/video-copy",
    "/s/:token/files/:id/video-copy",
    "/s/:token/files/:id/derivative",
  ])
    app.on(["GET", "POST"], path, (c) => {
      const state = c.var.state;
      const share = shared(state, c.req.param("token")!);
      const file = nestedFile(
        state,
        share,
        c.req.param("id") ?? share.targetId,
      );
      if (c.req.method === "POST") state.previewStates.set(file.id, "ready");
      return c.json({ status: previewStatus(state, file.id) });
    });
  for (const path of [
    "/s/:token/:action{(?:content|download|preview|thumbnail|poster)}",
    "/s/:token/files/:id/:action{(?:content|download|preview|thumbnail|poster)}",
  ])
    app.get(path, async (c) => {
      const state = c.var.state;
      const share = shared(state, c.req.param("token")!);
      const action = c.req.param("action");
      if (share.downloadDisabled && action === "download")
        throw new PreviewError(
          403,
          "Downloads are disabled for this sample link.",
        );
      const file = nestedFile(
        state,
        share,
        c.req.param("id") ?? share.targetId,
      );
      const response = byteResponse(
        await sampleBytes(
          state,
          c.var.assets,
          file.id,
          ["thumbnail", "poster"].includes(action!),
        ),
        ["thumbnail", "poster"].includes(action!) ||
          (action === "content" && needsPhotoPreview(file))
          ? "image/jpeg"
          : file.mimeType,
        c.req.raw,
        action === "download" ? file.name : undefined,
      );
      return action === "download"
        ? response
        : applyPublicShareContentPolicy(response, file.name);
    });
}
