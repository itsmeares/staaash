import path from "node:path";
import { lstat, mkdir, opendir, rm, writeFile } from "node:fs/promises";
import { z } from "zod";
import {
  normalizeOptionalEnvValue,
  resolveUploadStagingRetentionHours,
  resolveWorkspacePath,
} from "@staaash/config";

const optionalPositiveInteger = z.preprocess(
  normalizeOptionalEnvValue,
  z.coerce.number().int().positive().optional(),
);

const workerEnvSchema = z.object({
  UPLOAD_LOCATION: z.string().trim().min(1),
  UPLOAD_STAGING_RETENTION_HOURS: optionalPositiveInteger,
});

export const safeResolveStoragePath = (
  filesRoot: string,
  storageKey: string,
) => {
  const resolvedRoot = path.resolve(filesRoot);
  const resolvedPath = path.resolve(resolvedRoot, storageKey);
  const relativePath = path.relative(resolvedRoot, resolvedPath);

  if (
    relativePath === "" ||
    relativePath.startsWith("..") ||
    path.isAbsolute(relativePath)
  ) {
    throw new Error("Storage path resolves outside the files root.");
  }

  return resolvedPath;
};

export type WorkerStoragePaths = {
  filesRoot: string;
  tmpRoot: string;
  heartbeatPath: string;
  uploadStagingTtlMs: number;
  uploadStagingRetentionHoursOverride?: number;
};

export const getWorkerStoragePaths = (
  env: NodeJS.ProcessEnv = process.env,
  startDir = process.cwd(),
): WorkerStoragePaths => {
  const parsed = workerEnvSchema.parse(env);
  const filesRoot = resolveWorkspacePath(parsed.UPLOAD_LOCATION, startDir);
  const tmpRoot = path.resolve(filesRoot, "tmp");
  const retentionHours = resolveUploadStagingRetentionHours({
    environmentHours: parsed.UPLOAD_STAGING_RETENTION_HOURS,
  });

  return {
    filesRoot,
    tmpRoot,
    heartbeatPath: path.resolve(tmpRoot, "worker-heartbeat.json"),
    uploadStagingTtlMs: retentionHours * 60 * 60 * 1000,
    uploadStagingRetentionHoursOverride: parsed.UPLOAD_STAGING_RETENTION_HOURS,
  };
};

export const writeHeartbeat = async (
  heartbeatPath: string,
  timestamp = new Date(),
) => {
  await mkdir(path.dirname(heartbeatPath), { recursive: true });
  await writeFile(
    heartbeatPath,
    JSON.stringify({
      timestamp: timestamp.toISOString(),
    }),
    "utf8",
  );
};

const shouldCleanupStagedUpload = (
  createdAt: Date,
  ttlMs: number,
  now = new Date(),
) => now.getTime() - createdAt.getTime() >= ttlMs;

const canonicalStoragePath = (candidatePath: string) => {
  const resolvedPath = path.resolve(candidatePath);
  return process.platform === "win32"
    ? resolvedPath.toLowerCase()
    : resolvedPath;
};

export const toStorageKey = (filesRoot: string, absolutePath: string) =>
  path.relative(filesRoot, absolutePath).split(path.sep).join("/");

const isPathInsideRoot = (rootPath: string, candidatePath: string) => {
  const relativePath = path.relative(rootPath, candidatePath);
  return (
    relativePath !== "" &&
    !relativePath.startsWith("..") &&
    !path.isAbsolute(relativePath)
  );
};

const getStagingCleanupCandidate = ({
  tmpRoot,
  entryName,
  protectedPaths,
}: {
  tmpRoot: string;
  entryName: string;
  protectedPaths: Set<string>;
}) => {
  const absolutePath = path.resolve(tmpRoot, entryName);
  if (!isPathInsideRoot(tmpRoot, absolutePath)) {
    return null;
  }
  if (protectedPaths.has(canonicalStoragePath(absolutePath))) {
    return null;
  }
  return absolutePath;
};

export const cleanupExpiredStagingFiles = async ({
  tmpRoot,
  ttlMs,
  protectedPaths,
  now = new Date(),
}: {
  tmpRoot: string;
  ttlMs: number;
  protectedPaths: Iterable<string>;
  now?: Date;
}) => {
  const resolvedTmpRoot = path.resolve(tmpRoot);
  const canonicalProtectedPaths = new Set(
    Array.from(protectedPaths, canonicalStoragePath),
  );

  await mkdir(resolvedTmpRoot, { recursive: true });
  const directory = await opendir(resolvedTmpRoot);

  for await (const entry of directory) {
    if (!entry.isFile() || !entry.name.endsWith(".upload")) {
      continue;
    }

    const absolutePath = getStagingCleanupCandidate({
      tmpRoot: resolvedTmpRoot,
      entryName: entry.name,
      protectedPaths: canonicalProtectedPaths,
    });
    if (!absolutePath) {
      continue;
    }

    const stats = await lstat(absolutePath);
    if (!stats.isFile()) {
      continue;
    }

    if (!shouldCleanupStagedUpload(stats.mtime, ttlMs, now)) {
      continue;
    }

    await rm(absolutePath, {
      force: true,
    });
  }
};
