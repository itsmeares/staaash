import type { Hono } from "hono";

import { resolveViewerKind } from "@staaash/config/media-types";
import { DAY_MS } from "./backup-samples";
import { byteResponse } from "./media";
import { owned } from "./mutations";
import {
  PreviewError,
  fileOf,
  requireUser,
  type PreviewEnv,
  type State,
} from "./state";

const versionOf = (state: State, fileId: string, versionId: string) => {
  const version = state.versions
    .get(fileId)
    ?.find((item) => item.id === versionId);
  if (!version)
    throw new PreviewError(404, "That older version is no longer kept.");
  return version;
};

/** Long enough to see that it runs. */
const CHECK_MS = 2_500;

const fileCheck = (state: State, fileId: string) => {
  const file = owned(state, fileOf(state, fileId));
  if (Date.now() < (state.fileChecks.get(file.id) ?? 0)) return "checking";
  if (!file.contentDamaged) return "repaired";
  // One sample is in the backup, the other is not.
  if (!file.id.endsWith("-forest")) return "damaged";
  file.contentDamaged = false;
  file.storageRevision = (file.storageRevision ?? 0) + 1;
  state.versions.set(file.id, [
    {
      id: crypto.randomUUID(),
      mimeType: file.mimeType,
      sizeBytes: file.sizeBytes,
      savedAt: file.modifiedAt,
      replacedAt: new Date().toISOString(),
    },
    ...(state.versions.get(file.id) ?? []),
  ]);
  return "repaired";
};

export function mountVersions(app: Hono<PreviewEnv>) {
  app.post("/api/files/files/:id/check", (c) => {
    const { state } = c.var;
    const file = owned(state, fileOf(state, c.req.param("id")));
    state.fileChecks.set(file.id, Date.now() + CHECK_MS);
    return c.json({ status: fileCheck(state, file.id) });
  });
  app.get("/api/files/files/:id/check", (c) =>
    c.json({ status: fileCheck(c.var.state, c.req.param("id")) }),
  );
  app.get("/api/files/files/:id/versions", (c) => {
    const state = c.var.state;
    const file = owned(state, fileOf(state, c.req.param("id")));
    const retentionDays = state.settings.fileVersionRetentionDays;
    return c.json({
      retentionDays,
      versions: (state.versions.get(file.id) ?? []).map((version) => ({
        id: version.id,
        mimeType: version.mimeType,
        sizeBytes: version.sizeBytes,
        savedAt: version.savedAt,
        replacedAt: version.replacedAt,
        expiresAt: new Date(
          Date.parse(version.replacedAt) + retentionDays * DAY_MS,
        ).toISOString(),
        keptUntilDeleted: version.keptUntilDeleted ?? false,
        available: version.available ?? true,
      })),
    });
  });
  app.post("/api/files/files/:id/versions/:versionId/restore", (c) => {
    const state = c.var.state;
    const file = owned(state, fileOf(state, c.req.param("id")));
    const version = versionOf(state, file.id, c.req.param("versionId"));
    if (version.available === false)
      throw new PreviewError(
        409,
        "That older version's content is missing or changed on disk, so it can't be restored or downloaded.",
        "FILE_VERSION_DAMAGED",
      );
    const now = new Date().toISOString();
    const replaced = {
      id: crypto.randomUUID(),
      mimeType: file.mimeType,
      sizeBytes: file.sizeBytes,
      savedAt: file.modifiedAt,
      replacedAt: now,
    };
    state.versions.set(file.id, [
      ...(file.contentMissing ? [] : [replaced]),
      ...(state.versions.get(file.id) ?? []).filter(
        (item) => item.id !== version.id,
      ),
    ]);
    const current = state.blobs.get(file.id);
    if (current && !file.contentMissing) state.blobs.set(replaced.id, current);
    const restored = state.blobs.get(version.id);
    // Without bytes of its own, the version is the sample the file came with.
    if (restored) state.blobs.set(file.id, restored);
    else state.blobs.delete(file.id);
    state.blobs.delete(version.id);
    file.contentMissing = false;
    file.contentDamaged = false;
    file.mimeType = version.mimeType;
    file.viewerKind = resolveViewerKind(version.mimeType, file.name);
    file.sizeBytes = version.sizeBytes;
    file.updatedAt = now;
    file.clientModifiedAt = now;
    file.modifiedAt = now;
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
    state.blobs.delete(version.id);
    return c.json({ deletedVersionId: version.id });
  });
  app.post("/api/files/versions/delete-all", (c) => {
    const state = c.var.state;
    let deletedCount = 0;
    for (const [fileId, versions] of state.versions) {
      if (fileOf(state, fileId).ownerUserId !== requireUser(state).id) continue;
      deletedCount += versions.length;
      for (const version of versions) state.blobs.delete(version.id);
      state.versions.delete(fileId);
    }
    return c.json({ deletedCount });
  });
  app.get("/api/files/files/:id/versions/:versionId/download", async (c) => {
    const state = c.var.state;
    const file = owned(state, fileOf(state, c.req.param("id")));
    const version = versionOf(state, file.id, c.req.param("versionId"));
    return byteResponse(
      state.blobs.get(version.id) ?? (await c.var.assets.bytes(file.asset)),
      version.mimeType,
      c.req.raw,
      file.name,
      "attachment",
    );
  });
}
