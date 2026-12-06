import { jsonBody } from "./request";
import type { Hono } from "hono";
import { z } from "zod";
import type { PreviewEnv } from "./state";
import {
  type State,
  assertRoom,
  fileOf,
  PreviewError,
  publicFile,
  rootOf,
} from "./state";
import {
  addFile,
  createFolder,
  destination,
  nameConflicts,
  nameSchema,
  owned,
  saveContent,
  type UploadConflict,
} from "./mutations";

// Like the server, a save sent again with its key gets its first answer.
const saveReplies = new WeakMap<State, Map<string, unknown>>();

const conflictSchema = z.object({
  conflictStrategy: z.enum(["fail", "safeRename", "replace"]).optional(),
  ifFileId: z.string().optional(),
  ifRevision: z.number().int().optional(),
});

const sessionView = (
  upload: State["uploads"] extends Map<string, infer U> ? U : never,
) => ({
  id: upload.id,
  receivedBytes: upload.received,
  protocolVersion: 2,
  chunkSizeBytes: 1024 * 1024,
  completedChunks: [...upload.chunks].map(([start, data]) => ({
    chunkIndex: start / (1024 * 1024),
    startByte: start,
    endByte: start + data.byteLength,
    sizeBytes: data.byteLength,
  })),
  expiresAt: "2036-10-29T12:00:00.000Z",
});
const uploadOf = (state: State, id: string) => {
  const upload = state.uploads.get(id);
  if (!upload) throw new PreviewError(404, "Sample upload not found.");
  return upload;
};
function chunkStart(range: string, total: number, size: number) {
  const match = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(range);
  if (!match || Number(match[3]) !== total)
    throw new PreviewError(400, "Invalid sample chunk range.");
  const start = Number(match[1]),
    end = Number(match[2]);
  if (
    start % (1024 * 1024) !== 0 ||
    end - start + 1 !== size ||
    end >= total ||
    size > 1024 * 1024
  )
    throw new PreviewError(400, "Invalid sample chunk size.");
  return start;
}
export function mountUploads(app: Hono<PreviewEnv>) {
  app.post("/api/files/folders/ensure", async (c) => {
    const body = z
      .object({ folderId: z.string(), paths: z.array(z.string()).max(100) })
      .parse(await jsonBody(c.req.raw));
    const state = c.var.state;
    destination(state, body.folderId);
    const folders = body.paths.map((path) => {
      let parentId = body.folderId;
      for (const part of path.split("/")) {
        nameSchema.parse(part);
        const existing = state.folders.find(
          (f) => f.parentId === parentId && f.name === part && !f.deletedAt,
        );
        parentId = existing?.id ?? createFolder(state, parentId, part).id;
      }
      return { path, folderId: parentId };
    });
    return c.json({ folders }, 201);
  });
  app.post("/api/files/folders/:folderId/name-conflicts", async (c) => {
    const { names } = z
      .object({ names: z.array(z.string()).max(1000) })
      .parse(await jsonBody(c.req.raw));
    return c.json({
      taken: nameConflicts(c.var.state, c.req.param("folderId"), names),
    });
  });
  app.post("/api/files/files", async (c) => {
    const form = await c.req.formData();
    const folderId = z
      .string()
      .parse(form.get("folderId") ?? rootOf(c.var.state).id);
    const files = form
      .getAll("files")
      .filter((file): file is File => typeof file !== "string");
    if (!files.length) throw new PreviewError(400, "Choose a file to upload.");
    assertRoom(
      c.var.state,
      files.map((file) => file.size),
    );
    const manifest = z
      .array(conflictSchema)
      .parse(JSON.parse(String(form.get("manifest") ?? "[]")));
    const uploadedFiles = [];
    for (const [index, file] of files.entries())
      uploadedFiles.push(
        publicFile(
          addFile(
            c.var.state,
            folderId,
            file.name,
            file.type || "application/octet-stream",
            new Uint8Array(await file.arrayBuffer()),
            manifest[index],
          ),
        ),
      );
    return c.json({ uploadedFiles, failedFiles: [] }, 201);
  });
  app.post("/api/files/files/:id/content", async (c) => {
    const state = c.var.state;
    const key = c.req.header("idempotency-key");
    const replies = saveReplies.get(state) ?? new Map<string, unknown>();
    saveReplies.set(state, replies);
    if (key && replies.has(key)) return c.json(replies.get(key));
    const file = owned(state, fileOf(state, c.req.param("id")));
    const ifRevision = z.coerce
      .number()
      .int()
      .min(0)
      .parse(c.req.query("ifRevision"));
    const bytes = new Uint8Array(await c.req.arrayBuffer());
    const reply = {
      file: publicFile(saveContent(state, file, bytes, ifRevision)),
    };
    if (key) replies.set(key, reply);
    return c.json(reply);
  });
  app.post("/api/uploads/sessions", async (c) => {
    const body = z
      .object({
        originalName: nameSchema,
        mimeType: z.string(),
        totalSizeBytes: z.number().int().min(0),
        folderId: z.string().nullable().optional(),
        conflictStrategy: conflictSchema.shape.conflictStrategy,
      })
      .parse(await jsonBody(c.req.raw));
    const folder = destination(
      c.var.state,
      body.folderId ?? rootOf(c.var.state).id,
    );
    assertRoom(c.var.state, [body.totalSizeBytes]);
    const upload = {
      id: crypto.randomUUID(),
      name: body.originalName,
      mimeType: body.mimeType,
      folderId: folder.id,
      total: body.totalSizeBytes,
      chunks: new Map<number, Uint8Array<ArrayBuffer>>(),
      received: 0,
      conflictStrategy: body.conflictStrategy,
    };
    c.var.state.uploads.set(upload.id, upload);
    return c.json(sessionView(upload), 201);
  });
  app.get("/api/uploads/sessions/:id", (c) => {
    const upload = uploadOf(c.var.state, c.req.param("id"));
    return c.json({
      ...sessionView(upload),
      totalSizeBytes: upload.total,
      status: "receiving",
    });
  });
  app.patch("/api/uploads/sessions/:id", async (c) => {
    const upload = uploadOf(c.var.state, c.req.param("id"));
    const data = new Uint8Array(await c.req.arrayBuffer());
    const start = chunkStart(
      c.req.header("content-range") ?? "",
      upload.total,
      data.byteLength,
    );
    upload.chunks.set(start, data);
    upload.received = [...upload.chunks.values()].reduce(
      (sum, b) => sum + b.byteLength,
      0,
    );
    return c.json({
      receivedBytes: upload.received,
      chunkIndex: start / (1024 * 1024),
    });
  });
  app.delete("/api/uploads/sessions/:id", (c) => {
    c.var.state.uploads.delete(c.req.param("id"));
    return c.body(null, 204);
  });
  app.post("/api/uploads/sessions/:id/complete", async (c) => {
    const upload = uploadOf(c.var.state, c.req.param("id"));
    const text = await c.req.text();
    const conflict: UploadConflict = {
      ...conflictSchema.parse(text ? JSON.parse(text) : {}),
      conflictStrategy: upload.conflictStrategy,
    };
    if (upload.received !== upload.total)
      throw new PreviewError(409, "Finish sending the sample upload first.");
    const bytes = new Uint8Array(upload.total);
    for (const [start, data] of upload.chunks) bytes.set(data, start);
    c.var.state.uploads.delete(upload.id);
    try {
      return c.json(
        publicFile(
          addFile(
            c.var.state,
            upload.folderId,
            upload.name,
            upload.mimeType,
            bytes,
            conflict,
          ),
        ),
        201,
      );
    } catch (error) {
      c.var.state.uploads.set(upload.id, upload);
      throw error;
    }
  });
}
