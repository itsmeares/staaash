import os from "node:os";
import path from "node:path";
import { access, mkdir, rm, utimes, writeFile } from "node:fs/promises";

import { describe, expect, it } from "vite-plus/test";

import {
  cleanupExpiredStagingFiles,
  getWorkerStoragePaths,
} from "./storage-maintenance.js";

const createTempRoot = () =>
  path.join(os.tmpdir(), `staaash-worker-${Date.now()}-${Math.random()}`);

describe("worker storage maintenance", () => {
  it("preserves an explicit retention override in the worker paths", () => {
    const paths = getWorkerStoragePaths({
      UPLOAD_LOCATION: "/tmp/staaash-files",
      UPLOAD_STAGING_RETENTION_HOURS: "5",
    });

    expect(paths.uploadStagingTtlMs).toBe(5 * 60 * 60 * 1000);
    expect(paths.uploadStagingRetentionHoursOverride).toBe(5);
  });

  it("cleans up expired staged uploads only after ttl", async () => {
    const tmpRoot = createTempRoot();
    await mkdir(tmpRoot, { recursive: true });
    const staleUpload = path.join(tmpRoot, "stale.upload");
    const activeUpload = path.join(tmpRoot, "active.upload");
    await writeFile(staleUpload, "stale", "utf8");
    await writeFile(activeUpload, "active", "utf8");

    const now = new Date("2026-04-01T12:00:00.000Z");
    const ttlMs = 60_000;
    await utimes(
      staleUpload,
      new Date(now.getTime() - ttlMs - 1),
      new Date(now.getTime() - ttlMs - 1),
    );
    await utimes(
      activeUpload,
      new Date(now.getTime() - ttlMs + 1),
      new Date(now.getTime() - ttlMs + 1),
    );

    await cleanupExpiredStagingFiles({
      tmpRoot,
      ttlMs,
      protectedPaths: [],
      now,
    });

    await expect(access(staleUpload)).rejects.toBeDefined();
    await expect(access(activeUpload)).resolves.toBeUndefined();
    await rm(tmpRoot, { recursive: true, force: true });
  });

  it("protects canonical persisted paths while deleting prefix-only orphans", async () => {
    const tmpRoot = createTempRoot();
    await mkdir(tmpRoot, { recursive: true });
    const protectedUpload = path.join(tmpRoot, "custom-session-name.upload");
    const prefixOnlyOrphan = path.join(tmpRoot, "rs-no-session.upload");
    await writeFile(protectedUpload, "protected", "utf8");
    await writeFile(prefixOnlyOrphan, "orphan", "utf8");

    const now = new Date("2026-04-01T12:00:00.000Z");
    const ttlMs = 60_000;
    const staleTime = new Date(now.getTime() - ttlMs - 1);
    await utimes(protectedUpload, staleTime, staleTime);
    await utimes(prefixOnlyOrphan, staleTime, staleTime);

    await cleanupExpiredStagingFiles({
      tmpRoot,
      ttlMs,
      protectedPaths: [
        path.join(tmpRoot, "nested", "..", "custom-session-name.upload"),
      ],
      now,
    });

    await expect(access(protectedUpload)).resolves.toBeUndefined();
    await expect(access(prefixOnlyOrphan)).rejects.toBeDefined();
    await rm(tmpRoot, { recursive: true, force: true });
  });

  it("leaves non-staging and nested maintenance data untouched", async () => {
    const tmpRoot = createTempRoot();
    const heartbeatPath = path.join(tmpRoot, "worker-heartbeat.json");
    const lockPath = path.join(tmpRoot, "locks", "upload.lock");
    const pendingDeletePath = path.join(
      tmpRoot,
      "pending-delete",
      "stale.upload",
    );
    const derivativePath = path.join(tmpRoot, "derivatives", "stale.upload");
    const ordinaryFile = path.join(tmpRoot, "ordinary.tmp");
    const uploadDirectory = path.join(tmpRoot, "directory.upload");
    const filesToKeep = [
      heartbeatPath,
      lockPath,
      pendingDeletePath,
      derivativePath,
      ordinaryFile,
    ];
    await mkdir(path.dirname(lockPath), { recursive: true });
    await mkdir(path.dirname(pendingDeletePath), { recursive: true });
    await mkdir(path.dirname(derivativePath), { recursive: true });
    await mkdir(uploadDirectory);
    await Promise.all(
      filesToKeep.map((filePath) => writeFile(filePath, "keep", "utf8")),
    );

    const now = new Date("2026-04-01T12:00:00.000Z");
    const ttlMs = 60_000;
    const staleTime = new Date(now.getTime() - ttlMs - 1);
    await Promise.all(
      filesToKeep.map((filePath) => utimes(filePath, staleTime, staleTime)),
    );

    await cleanupExpiredStagingFiles({
      tmpRoot,
      ttlMs,
      protectedPaths: [],
      now,
    });

    for (const filePath of [...filesToKeep, uploadDirectory]) {
      await expect(access(filePath)).resolves.toBeUndefined();
    }
    await rm(tmpRoot, { recursive: true, force: true });
  });
});
