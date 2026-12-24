import type { Context, Hono } from "hono";
import type { File, Folder, PreviewEnv } from "./state";
import { needsPhotoPreview } from "@staaash/config/media-types";
import { buildSafeRenamedFileName } from "@staaash/config/file-names";
import { z } from "zod";
import { jsonBody } from "./request";
import {
  PreviewError,
  assertContent,
  rootOf,
  fileOf,
  folderOf,
  isDeleted,
  pathOf,
  publicFolder,
  previewStatus,
} from "./state";
import {
  owned,
  destination,
  nameSchema,
  changeItem,
  createFolder,
  siblingsOf,
} from "./mutations";
import { byteResponse, sampleBytes } from "./media";
import { assertLockedOpen } from "./locked";

const selectedItems = z
  .array(z.object({ id: z.string(), kind: z.enum(["file", "folder"]) }))
  .min(1);

export function mountFiles(app: Hono<PreviewEnv>) {
  app.post("/api/files/folders", async (c) => {
    const body = await jsonBody(c.req.raw);
    return c.json(
      {
        folder: publicFolder(
          createFolder(
            c.var.state,
            z
              .string()
              .parse(body.parentId ?? body.folderId ?? rootOf(c.var.state).id),
            nameSchema.parse(body.name),
          ),
        ),
      },
      201,
    );
  });
  app.get("/api/files/folders/tree", (c) =>
    c.json({
      instanceName: c.var.state.instanceName,
      folders: c.var.state.folders
        .filter(
          (f) =>
            f.ownerUserId === c.var.state.userId &&
            !f.locked &&
            !isDeleted(c.var.state, f),
        )
        .map((f) => ({
          ...publicFolder(f),
          pathLabel: pathOf(c.var.state, f.id),
          color: f.color ?? null,
        })),
    }),
  );
  app.post("/api/files/folders/:id/appearance", async (c) => {
    const body = await jsonBody(c.req.raw);
    const folder = owned(c.var.state, folderOf(c.var.state, c.req.param("id")));
    assertLockedOpen(c.var.state, folder);
    folder.color = z
      .string()
      .nullable()
      .parse(body.color ?? null);
    folder.icon = z
      .string()
      .nullable()
      .parse(body.icon ?? null);
    return c.json({ color: folder.color, icon: folder.icon });
  });
  app.post("/api/files/files/:id/:action{(?:derivative|video-copy)}", (c) => {
    const file = owned(c.var.state, fileOf(c.var.state, c.req.param("id")));
    c.var.state.previewStates.set(file.id, "ready");
    return c.json({ status: "ready" });
  });
  app.post("/api/files/:kind/:id/:action", async (c) =>
    c.json(
      changeItem(
        c.var.state,
        c.req.param("kind"),
        c.req.param("id"),
        c.req.param("action"),
        await jsonBody(c.req.raw),
      ),
    ),
  );
  app.get("/api/files/move", (c) => c.json([...c.var.state.moves.values()]));
  app.post("/api/files/move", async (c) => {
    const body = await jsonBody(c.req.raw);
    const items = selectedItems.parse(body.items);
    const target = destination(
      c.var.state,
      z.string().parse(body.destinationFolderId ?? rootOf(c.var.state).id),
    );
    const results = items.map((item) => {
      try {
        changeItem(
          c.var.state,
          item.kind === "file" ? "files" : "folders",
          item.id,
          "move",
          { destinationFolderId: target.id },
        );
        return { ...item, status: "moved" as const };
      } catch (error) {
        return {
          ...item,
          status: "failed" as const,
          code: "MOVE_FAILED",
          error: error instanceof Error ? error.message : "Sample move failed.",
        };
      }
    });
    const response = {
      movedCount: results.filter((r) => r.status === "moved").length,
      failedCount: results.filter((r) => r.status === "failed").length,
      results,
    };
    const operation = {
      operationId: crypto.randomUUID(),
      status: "succeeded" as const,
      response,
    };
    c.var.state.moves.set(operation.operationId, operation);
    return c.json(operation);
  });
  app.post("/api/files/copy", async (c) => {
    const body = await jsonBody(c.req.raw);
    const state = c.var.state;
    const items = selectedItems.parse(body.items);
    const target = destination(
      state,
      z.string().parse(body.destinationFolderId),
    );
    const now = new Date().toISOString();
    const freeName = (name: string, parentId: string, keepExtension = true) =>
      buildSafeRenamedFileName(
        name,
        siblingsOf(state, parentId).map((item) => item.name),
        { keepExtension },
      );
    const copyFile = (file: File, folder: Folder): File => {
      const copy = {
        ...file,
        id: crypto.randomUUID(),
        folderId: folder.id,
        name: freeName(file.name, folder.id),
        locked: folder.locked,
        favorite: false,
        pinned: false,
        clientModifiedAt: file.modifiedAt,
        createdAt: now,
        updatedAt: now,
      };
      state.files.push(copy);
      const bytes = state.blobs.get(file.id);
      if (bytes) state.blobs.set(copy.id, bytes);
      return copy;
    };
    const copyFolder = (folder: Folder, parent: Folder): Folder => {
      const copy = {
        ...folder,
        id: crypto.randomUUID(),
        parentId: parent.id,
        name: freeName(folder.name, parent.id, false),
        locked: parent.locked,
        color: null,
        icon: null,
        favorite: false,
        pinned: false,
        createdAt: now,
        updatedAt: now,
        modifiedAt: now,
      };
      const children = siblingsOf(state, folder.id);
      state.folders.push(copy);
      for (const child of children) {
        if ("folderId" in child) copyFile(child, copy);
        else copyFolder(child, copy);
      }
      return copy;
    };
    const sources = items.map((item) =>
      owned(
        state,
        item.kind === "file"
          ? fileOf(state, item.id)
          : folderOf(state, item.id),
      ),
    );
    for (const source of sources) {
      if (source.locked && !target.locked)
        throw new PreviewError(
          409,
          "Copies stay in Locked. Use Move out.",
          "LOCKED_COPY_OUT",
        );
      for (
        let at: Folder | undefined = target;
        at;
        at = state.folders.find((f) => f.id === at!.parentId)
      )
        if (at.id === source.id)
          throw new PreviewError(
            409,
            "A folder cannot be copied into itself or one of its descendants.",
            "FOLDER_COPY_CYCLE",
          );
    }
    const copies = sources.map((source) =>
      "folderId" in source
        ? { ...copyFile(source, target), kind: "file" as const }
        : { ...copyFolder(source, target), kind: "folder" as const },
    );
    return c.json({
      copies: copies.map(({ id, kind, name }) => ({ id, kind, name })),
    });
  });
  app.get("/api/files/move/:id", (c) => {
    const move = c.var.state.moves.get(c.req.param("id"));
    if (!move) throw new PreviewError(404, "Move not found.");
    return c.json(move);
  });
  // Locked's trash empties alone, and the main one leaves Locked be.
  const clearTrash = (c: Context<PreviewEnv>, locked: boolean) => {
    const state = c.var.state;
    const inTrash = (item: File | Folder) =>
      item.ownerUserId === state.userId &&
      (item.locked ?? false) === locked &&
      isDeleted(state, item);
    const files = state.files.filter(inTrash);
    const folders = state.folders.filter(inTrash);
    const ids = new Set([...files, ...folders].map((i) => i.id));
    state.files = state.files.filter((f) => !ids.has(f.id));
    state.folders = state.folders.filter((f) => !ids.has(f.id));
    state.shares = state.shares.filter((s) => !ids.has(s.targetId));
    // Like the server, versions go with their file.
    for (const id of ids) {
      state.blobs.delete(id);
      state.versions.delete(id);
    }
    const response = {
      deletedFileCount: files.length,
      deletedFolderCount: folders.length,
    };
    if (!/respond-async/i.test(c.req.header("prefer") ?? "")) {
      return c.json(response);
    }
    // The preview has no worker, so the run has already finished.
    return c.json(
      {
        operationId: crypto.randomUUID(),
        status: "succeeded",
        totalCount: ids.size,
        doneCount: ids.size,
        response,
      },
      202,
    );
  };
  app.post("/api/files/trash/clear", (c) => clearTrash(c, false));
  app.post("/api/locked/trash/clear", (c) => {
    assertLockedOpen(c.var.state, { locked: true });
    return clearTrash(c, true);
  });
  app.get("/api/files/files/:id/:action", async (c) => {
    const state = c.var.state;
    const file = owned(state, fileOf(state, c.req.param("id")));
    if (isDeleted(state, file))
      throw new PreviewError(404, "File is in Trash.");
    assertLockedOpen(state, file);
    assertContent(file);
    const action = c.req.param("action");
    if (action === "derivative" || action === "video-copy")
      return c.json({ status: previewStatus(state, file.id) });
    if (!["content", "download", "thumbnail", "preview"].includes(action))
      throw new PreviewError(404, "Unknown sample file request.");
    // Like the server, a RAW, HEIC or TIFF photo has no content until its JPEG is made.
    if (
      action === "content" &&
      needsPhotoPreview(file) &&
      previewStatus(state, file.id) !== "ready"
    )
      throw new PreviewError(503, "Preview not ready.");
    // Read before the bytes, which may load: a save meanwhile changes it.
    const revision = file.storageRevision ?? 0;
    const response = byteResponse(
      await sampleBytes(state, c.var.assets, file.id, action === "thumbnail"),
      action === "thumbnail" ? "image/jpeg" : file.mimeType,
      c.req.raw,
      action === "thumbnail" ? undefined : file.name,
      action === "download" ? "attachment" : "inline",
    );
    // Like the server, the content carries its revision, which a save names.
    if (action === "content") response.headers.set("ETag", `"${revision}"`);
    return response;
  });
  app.post("/api/files/archives", (c) =>
    c.json({
      archiveId: "sample",
      status: c.var.state.scenario === "error" ? "failed" : "ready",
    }),
  );
  app.get("/api/files/archives/:id", (c) =>
    c.json({
      status: c.var.state.scenario === "error" ? "failed" : "ready",
      fileCount: 1,
      sizeBytes: String(c.var.assets.size("sample.zip")),
      processedBytes: null,
      totalBytes: null,
      error: c.var.state.scenario === "error" ? "Sample archive failed." : null,
    }),
  );
  app.get("/api/files/archives/:id/download", async (c) =>
    byteResponse(
      await c.var.assets.bytes("sample.zip"),
      "application/zip",
      c.req.raw,
      "Sample files.zip",
    ),
  );
}
