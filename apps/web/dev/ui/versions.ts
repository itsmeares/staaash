import type { Hono } from "hono";

import { byteResponse, sampleBytes } from "./media";
import { owned } from "./mutations";
import { PreviewError, fileOf, type PreviewEnv, type State } from "./state";

const DAY_MS = 24 * 60 * 60 * 1000;

const versionOf = (state: State, fileId: string, versionId: string) => {
  const version = state.versions
    .get(fileId)
    ?.find((item) => item.id === versionId);
  if (!version)
    throw new PreviewError(404, "That older version is no longer kept.");
  return version;
};

export function mountVersions(app: Hono<PreviewEnv>) {
  app.get("/api/files/files/:id/versions", (c) => {
    const state = c.var.state;
    const file = owned(state, fileOf(state, c.req.param("id")));
    const retentionDays = state.settings.fileVersionRetentionDays;
    return c.json({
      retentionDays,
      versions: (state.versions.get(file.id) ?? []).map((version) => ({
        ...version,
        expiresAt: new Date(
          Date.parse(version.replacedAt) + retentionDays * DAY_MS,
        ).toISOString(),
      })),
    });
  });
  app.post("/api/files/files/:id/versions/:versionId/restore", (c) => {
    const state = c.var.state;
    const file = owned(state, fileOf(state, c.req.param("id")));
    const version = versionOf(state, file.id, c.req.param("versionId"));
    const now = new Date().toISOString();
    state.versions.set(file.id, [
      {
        id: crypto.randomUUID(),
        mimeType: file.mimeType,
        sizeBytes: file.sizeBytes,
        savedAt: file.clientModifiedAt ?? file.updatedAt,
        replacedAt: now,
      },
      ...(state.versions.get(file.id) ?? []).filter(
        (item) => item.id !== version.id,
      ),
    ]);
    file.sizeBytes = version.sizeBytes;
    file.clientModifiedAt = now;
    file.storageRevision = (file.storageRevision ?? 0) + 1;
    return c.json({ file });
  });
  app.post("/api/files/files/:id/versions/:versionId/delete", (c) => {
    const state = c.var.state;
    const file = owned(state, fileOf(state, c.req.param("id")));
    const version = versionOf(state, file.id, c.req.param("versionId"));
    state.versions.set(
      file.id,
      (state.versions.get(file.id) ?? []).filter(
        (item) => item.id !== version.id,
      ),
    );
    return c.json({ deletedVersionId: version.id });
  });
  app.get("/api/files/files/:id/versions/:versionId/download", async (c) => {
    const state = c.var.state;
    const file = owned(state, fileOf(state, c.req.param("id")));
    versionOf(state, file.id, c.req.param("versionId"));
    return byteResponse(
      await sampleBytes(state, c.var.assets, file.id, false),
      file.mimeType,
      c.req.raw,
      file.name,
      "attachment",
    );
  });
}
