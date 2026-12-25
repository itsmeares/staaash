import { randomUUID } from "node:crypto";
import { access, mkdir, rm, utimes, writeFile } from "node:fs/promises";
import path from "node:path";

import { listAdminBackgroundJobs } from "@staaash/db/admin";
import { readArchiveSelection } from "@staaash/db/archive-selection";
import {
  ensureBackgroundJobScheduled,
  listBackgroundJobEvents,
  listWorkerInstances,
  markWorkerInstanceStopped,
  registerWorkerInstance,
  type SupportedBackgroundJobKind,
} from "@staaash/db/jobs";
import {
  buildDerivativeStorageKey,
  findReadyDerivative,
  scheduleDerivativeGenerate,
  touchDerivativeShared,
  touchDerivativeViewed,
} from "@staaash/db/media-derivatives";
import {
  findRestoreReconciliationRunByBackgroundJobId,
  listRecentRestoreReconciliationRuns,
  readLatestRestoreReconciliationRun,
} from "@staaash/db/reconciliation";
import {
  findExpiredZipArchives,
  findOrCreateZipArchive,
} from "@staaash/db/zip-archives";
import { beforeAll, beforeEach, expect, it, vi } from "vite-plus/test";

import { handleMediaDerivativeGenerate } from "../../worker/src/handlers/media-derivative.js";
import { WorkerRunner } from "../../worker/src/runner.js";
import { schedulePeriodicJobs } from "../../worker/src/job-registry.js";
import { getWorkerStoragePaths } from "../../worker/src/storage-maintenance.js";
import { createFilesService } from "./files/service";
import {
  createFolder,
  createInstance,
  createOwner,
  createStoredFile,
  insert,
  row,
  rows,
  sql,
} from "./plain-sql.test-helper";
import { getStoragePath } from "./storage";

// The real worker on a real database and disk. Only FFmpeg is replaced.

vi.mock("../../worker/src/ffmpeg.js", async (original) => {
  const write = async (_input: string, output: string) =>
    writeFile(output, "made by ffmpeg");
  return {
    ...(await original<object>()),
    getFfmpegHealth: () => ({ available: true }),
    runFfprobe: async () => ({
      streams: [
        { codec_type: "video", codec_name: "h264", width: 640, height: 360 },
        { codec_type: "audio", codec_name: "aac" },
      ],
      format: { duration: "12.5" },
    }),
    isStreamCopyCompatible: () => true,
    runFfmpegStreamCopy: write,
    runFfmpegThumbnail: write,
  };
});

const DAY_MS = 24 * 60 * 60 * 1000;
const daysAgo = (days: number) => new Date(Date.now() - days * DAY_MS);

const service = createFilesService();
const storagePaths = getWorkerStoragePaths();
const workerId = "test-worker";
const runners = (["general", "small-archive", "small-media"] as const).map(
  (lane) => new WorkerRunner({ workerId, storagePaths, lane }),
);

const exists = (storageKey: string) =>
  access(getStoragePath(storageKey)).then(
    () => true,
    () => false,
  );

const queue = async (
  kind: SupportedBackgroundJobKind,
  payloadJson: Record<string, unknown> = {},
) =>
  (
    await ensureBackgroundJobScheduled({
      kind,
      runAt: new Date(),
      payloadJson,
      maxAttempts: 2,
    })
  ).job.id;

const runDueJobs = async () => {
  for (const runner of runners) await runner.drainDueJobs();
};

/** Also runs the jobs a failure put back for later. */
const runJobs = async () => {
  await sql(
    // A second back: the column rounds up to a millisecond, which is not due yet.
    `UPDATE "BackgroundJob" SET "runAt" = now() - interval '1 second' WHERE status = 'queued' AND "attemptCount" > 0`,
  );
  await runDueJobs();
};

beforeAll(async () => {
  await createInstance();
  await registerWorkerInstance({
    id: workerId,
    hostname: "test-host",
    pid: 1,
    version: "1.0.0",
  });
});

beforeEach(async () => {
  await sql(`DELETE FROM "BackgroundJob"`);
  await sql(`DELETE FROM "SystemSettings"`);
});

it("makes a zip, keeps its history, and deletes it when it expires", async () => {
  const owner = await createOwner();
  const folder = await createFolder(owner, owner.rootId, "Trip");
  await createStoredFile(owner, folder.id, "Trip/a.txt");
  await createStoredFile(owner, folder.id, "Trip/b.txt");
  const selection = await readArchiveSelection(owner.id, [], [folder.id]);
  const { archive } = await findOrCreateZipArchive({
    userId: owner.id,
    contentKey: selection.contentKey,
    idsJson: { fileIds: [], folderIds: [folder.id] },
    retentionDays: 1,
    sourceSizeBytes: 26n,
  });

  await runJobs();

  const storageKey = `archives/${archive.id}.zip`;
  expect(await row("ZipArchive", archive.id)).toMatchObject({
    status: "ready",
    storageKey,
    fileName: "Trip.zip",
    fileCount: 2,
    error: null,
    storageRevision: 1,
  });
  expect(await exists(storageKey)).toBe(true);
  const [job] = await rows("BackgroundJob", "kind = 'zip.archive.generate'");
  expect(job).toMatchObject({ status: "succeeded", attemptCount: 1 });
  const events = await listBackgroundJobEvents({ jobId: job!.id as string });
  expect(events.map((event) => event.type)).toEqual([
    "queued",
    "claimed",
    "started",
    "succeeded",
  ]);
  expect(events[2]).toMatchObject({
    message: "Job handler started.",
    workerId,
    metadataJson: {},
  });
  expect(await listWorkerInstances()).toMatchObject([
    { id: workerId, status: "idle", currentJobId: null, pid: 1 },
  ]);

  await queue("zip.archive.cleanup");
  await runJobs();
  expect(await exists(storageKey)).toBe(true);

  await sql(`DELETE FROM "BackgroundJob"`);
  await sql(`UPDATE "ZipArchive" SET "expiresAt" = $1`, [
    daysAgo(1).toISOString(),
  ]);
  await queue("zip.archive.cleanup");
  await runJobs();
  expect(await row("ZipArchive", archive.id)).toBeNull();
  expect(await exists(storageKey)).toBe(false);
});

it("says why a zip failed and tries again", async () => {
  const owner = await createOwner();
  const file = await createStoredFile(owner, owner.rootId, "gone.txt");
  const selection = await readArchiveSelection(owner.id, [file.id], []);
  const { archive } = await findOrCreateZipArchive({
    userId: owner.id,
    contentKey: selection.contentKey,
    idsJson: { fileIds: [file.id], folderIds: [] },
    retentionDays: 1,
    sourceSizeBytes: 17n,
  });
  await rm(getStoragePath(file.storageKey as string));

  await runDueJobs();
  expect(await row("ZipArchive", archive.id)).toMatchObject({
    status: "failed",
    error: expect.stringContaining("ENOENT"),
  });
  expect((await rows("BackgroundJob"))[0]).toMatchObject({
    status: "queued",
    attemptCount: 1,
    lastError: expect.stringContaining("ENOENT"),
  });
  expect(
    await findExpiredZipArchives(new Date(Date.now() + 2 * DAY_MS)),
  ).toEqual([expect.objectContaining({ id: archive.id })]);

  await writeFile(getStoragePath(file.storageKey as string), "back again");
  await runJobs();
  expect(await row("ZipArchive", archive.id)).toMatchObject({
    status: "ready",
    error: null,
  });
});

const createVideo = (owner: { id: string }, folderId: string, name: string) =>
  createStoredFile(owner, folderId, name, { mimeType: "video/mp4" });

it("makes previews and deletes only the old ones nobody shares", async () => {
  const owner = await createOwner();
  const sharedFolder = await createFolder(owner, owner.rootId, "Shared");
  const inner = await createFolder(owner, sharedFolder.id, "Inner");
  const videos = {
    old: await createVideo(owner, owner.rootId, "old.mp4"),
    viewed: await createVideo(owner, owner.rootId, "viewed.mp4"),
    shared: await createVideo(owner, owner.rootId, "shared.mp4"),
    expiredShare: await createVideo(owner, owner.rootId, "expired.mp4"),
    inSharedFolder: await createVideo(owner, inner.id, "Shared/Inner/in.mp4"),
  };
  const all = Object.values(videos);
  for (const { id } of all) {
    await scheduleDerivativeGenerate({
      fileId: id,
      reason: "manual-regenerate",
    });
    await scheduleDerivativeGenerate({
      fileId: id,
      kind: "thumbnail",
      profile: "thumb-480",
      reason: "upload",
    });
  }
  await runJobs();
  expect(await rows("BackgroundJob", `"lastError" IS NOT NULL`)).toEqual([]);

  const preview = await findReadyDerivative(videos.old.id);
  const storageKey = buildDerivativeStorageKey(
    owner.id,
    videos.old.id,
    "preview-1080p",
  );
  expect(preview).toMatchObject({
    storageKey,
    mimeType: "video/mp4",
    sizeBytes: 14n,
    width: 640,
    height: 360,
    durationSeconds: 12.5,
    videoCodec: "h264",
    audioCodec: "aac",
    storageRevision: 1,
  });
  expect(preview!.generatedAt).toBeInstanceOf(Date);
  expect(await exists(storageKey)).toBe(true);

  // Asking again because the video would not play finds the ready copy.
  await sql(`DELETE FROM "BackgroundJob"`);
  await scheduleDerivativeGenerate({
    fileId: videos.old.id,
    reason: "unplayable",
  });
  await runJobs();
  expect(await findReadyDerivative(videos.old.id)).toEqual(preview);

  const tomorrow = new Date(Date.now() + DAY_MS);
  const createShare = (values: Record<string, unknown>) =>
    insert("ShareLink", {
      createdByUserId: owner.id,
      tokenLookupKey: randomUUID(),
      tokenHash: randomUUID(),
      ...values,
    });
  await createShare({
    targetType: "file",
    fileId: videos.shared.id,
    expiresAt: tomorrow,
  });
  await createShare({
    targetType: "file",
    fileId: videos.expiredShare.id,
    expiresAt: daysAgo(1),
  });
  await createShare({
    targetType: "folder",
    folderId: sharedFolder.id,
    expiresAt: tomorrow,
  });
  await sql(
    `UPDATE "MediaDerivative" SET "updatedAt" = $1, "generatedAt" = $1`,
    [daysAgo(60).toISOString()],
  );
  await touchDerivativeViewed(
    (await findReadyDerivative(videos.viewed.id))!.id,
    new Date(),
  );
  await touchDerivativeShared(
    videos.shared.id,
    "preview",
    "preview-1080p",
    daysAgo(50),
  );
  await sql(
    `UPDATE "MediaDerivative" SET "updatedAt" = $1 WHERE "lastViewedAt" IS NOT NULL OR "lastSharedAt" IS NOT NULL`,
    [daysAgo(60).toISOString()],
  );

  const left = async (kind: string) => {
    const kept = await rows(
      "MediaDerivative",
      `kind = $1 AND status = 'ready'`,
      [kind],
    );
    return Object.entries(videos)
      .filter(([, video]) => kept.some((item) => item.fileId === video.id))
      .map(([name]) => name);
  };
  const cleanUp = async (retentionDays: number) => {
    await sql(
      `INSERT INTO "SystemSettings" (id, "mediaPreviewRetentionDays", "updatedAt") VALUES ('singleton', $1, now())
       ON CONFLICT (id) DO UPDATE SET "mediaPreviewRetentionDays" = $1`,
      [retentionDays],
    );
    // A planned run due within 15 minutes would count as this one.
    await sql(`DELETE FROM "BackgroundJob"`);
    await queue("media.derivative.cleanup");
    await runJobs();
    expect(await rows("BackgroundJob", `"lastError" IS NOT NULL`)).toEqual([]);
  };

  // 0 keeps every copy.
  await cleanUp(0);
  expect(await left("preview")).toEqual(Object.keys(videos));
  await cleanUp(14);
  expect(await left("preview")).toEqual(["viewed", "shared", "inSharedFolder"]);
  expect(await left("thumbnail")).toEqual(Object.keys(videos));
  expect(await exists(storageKey)).toBe(false);
  expect(
    await rows("MediaDerivative", `"fileId" = $1 AND kind = 'preview'`, [
      videos.old.id,
    ]),
  ).toMatchObject([
    {
      status: "stale",
      storageKey: null,
      sizeBytes: null,
      storageRevision: 2,
    },
  ]);
});

it("stops a preview that was cancelled", async () => {
  const owner = await createOwner();
  const video = await createVideo(owner, owner.rootId, "stop.mp4");
  const { job } = await scheduleDerivativeGenerate({
    fileId: video.id,
    reason: "manual-regenerate",
  });
  const stop = new AbortController();
  stop.abort();
  await handleMediaDerivativeGenerate(job, storagePaths, {
    signal: stop.signal,
    workerId,
    storagePaths,
    emitEvent: async () => {},
    updateProgress: async () => {},
  });
  expect(await rows("MediaDerivative", `"fileId" = $1`, [video.id])).toEqual([
    expect.objectContaining({ status: "stale", storageKey: null, error: null }),
  ]);
});

it("deletes old trash and keeps the rest", async () => {
  const owner = await createOwner();
  const folder = await createFolder(owner, owner.rootId, "Old folder");
  const inner = await createFolder(owner, folder.id, "Inner");
  await createStoredFile(owner, inner.id, "Old folder/Inner/deep.txt");
  const oldFile = await createStoredFile(owner, owner.rootId, "old.txt");
  const newFile = await createStoredFile(owner, owner.rootId, "new.txt");
  const kept = await createStoredFile(owner, owner.rootId, "kept.txt");
  await service.trashFolder({ ...owner.actor, folderId: folder.id });
  await service.trashFile({ ...owner.actor, fileId: oldFile.id });
  await service.trashFile({ ...owner.actor, fileId: newFile.id });
  const age = async (days: number) => {
    for (const table of ["File", "Folder", "TrashEntry"])
      await sql(
        `UPDATE "${table}" SET "deletedAt" = $1 WHERE "deletedAt" IS NOT NULL AND "ownerUserId" = $2
           ${table === "TrashEntry" ? `AND "rootEntityId" <> $3` : `AND id <> $3`}`,
        [daysAgo(days).toISOString(), owner.id, newFile.id],
      );
  };

  // 30 days until the owner picks another number.
  await age(29);
  await queue("trash.retention");
  await runJobs();
  expect(
    await rows("File", `"ownerUserId" = $1 AND "deletedAt" IS NOT NULL`, [
      owner.id,
    ]),
  ).toHaveLength(3);

  await sql(`DELETE FROM "BackgroundJob"`);
  await insert("SystemSettings", { id: "singleton", trashRetentionDays: 10 });
  const oldKey = (await row("File", oldFile.id))!.storageKey as string;
  const newKey = (await row("File", newFile.id))!.storageKey as string;
  expect(await exists(oldKey)).toBe(true);
  await queue("trash.retention");
  await runJobs();

  expect(await rows("BackgroundJob", `"lastError" IS NOT NULL`)).toEqual([]);
  expect(
    (await rows("File", `"ownerUserId" = $1`, [owner.id])).map((f) => f.id),
  ).toEqual(expect.arrayContaining([newFile.id, kept.id]));
  expect(await rows("File", `"ownerUserId" = $1`, [owner.id])).toHaveLength(2);
  expect(await rows("Folder", `"ownerUserId" = $1`, [owner.id])).toMatchObject([
    { id: owner.rootId },
  ]);
  expect(await exists(oldKey)).toBe(false);
  expect(await exists(newKey)).toBe(true);
  expect(await exists(kept.storageKey as string)).toBe(true);
});

it("removes temporary files only when no job still needs them", async () => {
  const owner = await createOwner();
  const video = await createVideo(owner, owner.rootId, "temp.mp4");
  const derivative = (profile: string, kind: string) =>
    insert("MediaDerivative", {
      fileId: video.id,
      kind,
      profile,
      status: "processing",
    });
  const active = await derivative("thumb-480", "thumbnail");
  const left = await derivative("preview-1080p", "preview");
  const activeZip = randomUUID();
  const leftZip = randomUUID();
  const later = new Date(Date.now() + DAY_MS);
  for (const [kind, dedupeKey] of [
    [
      "media.derivative.generate",
      `media.derivative.generate:${video.id}:thumbnail:thumb-480`,
    ],
    ["zip.archive.generate", `zip.archive.generate:${activeZip}`],
  ])
    await insert("BackgroundJob", {
      kind,
      dedupeKey,
      runAt: later,
      payloadJson: {},
    });
  const temp = async (name: string) => {
    const file = path.join(storagePaths.tmpRoot, name);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, "temporary");
    await utimes(file, daysAgo(30), daysAgo(30));
    return `tmp/${name}`;
  };
  const keys = {
    active: await temp(`derivatives/${active.id}.jpg.tmp`),
    left: await temp(`derivatives/${left.id}.mp4.tmp`),
    unknown: await temp(`derivatives/${randomUUID()}.jpg.tmp`),
    activeZip: await temp(`archives/${activeZip}.zip.tmp`),
    leftZip: await temp(`archives/${leftZip}.zip.tmp`),
  };

  await queue("staging.cleanup");
  await runJobs();

  expect(await rows("BackgroundJob", `"lastError" IS NOT NULL`)).toEqual([]);
  expect(
    Object.fromEntries(
      await Promise.all(
        Object.entries(keys).map(async ([name, key]) => [
          name,
          await exists(key),
        ]),
      ),
    ),
  ).toEqual({
    active: true,
    left: false,
    unknown: false,
    activeZip: true,
    leftZip: false,
  });
});

it("checks every file after a restore and records each step", async () => {
  const owner = await createOwner();
  const here = await createStoredFile(owner, owner.rootId, "here.txt");
  const lost = await createStoredFile(owner, owner.rootId, "lost.txt");
  await rm(getStoragePath(lost.storageKey as string));
  await writeFile(getStoragePath(`files/${owner.id}/extra.txt`), "no row");
  const jobId = await queue("restore.reconcile", {
    triggeredByUserId: owner.id,
  });

  // The first try fails, so the record waits in the queue again.
  await sql(
    `ALTER TABLE "File" ADD CONSTRAINT "test_no_missing" CHECK ("storageStatus" <> 'missing') NOT VALID`,
  );
  await runDueJobs();
  expect(await readLatestRestoreReconciliationRun()).toMatchObject({
    backgroundJobId: jobId,
    status: "queued",
    completedAt: null,
    lastError: expect.stringContaining("test_no_missing"),
  });
  await sql(`ALTER TABLE "File" DROP CONSTRAINT "test_no_missing"`);

  await runJobs();
  const [run] = await listRecentRestoreReconciliationRuns();
  expect(
    await findRestoreReconciliationRunByBackgroundJobId(run!.backgroundJobId!),
  ).toEqual(run);
  expect(run).toMatchObject({
    backgroundJobId: jobId,
    triggeredByUserId: owner.id,
    status: "succeeded",
    lastError: null,
    missingOriginalCount: 1,
  });
  expect(run!.completedAt).toBeInstanceOf(Date);
  expect(run!.details.missingOriginals).toMatchObject([{ fileId: lost.id }]);
  expect(run!.details.orphanedStorageKeys).toContain("files/…/extra.txt");
  expect(await row("File", lost.id)).toMatchObject({
    storageStatus: "missing",
    storageMissingAt: expect.any(String),
  });
  expect(await row("File", here.id)).toMatchObject({
    storageStatus: "available",
    storageCheckedAt: expect.any(String),
    storageMissingAt: null,
  });
});

it("gives up on a restore check after its last try", async () => {
  const owner = await createOwner();
  const lost = await createStoredFile(owner, owner.rootId, "lost.txt");
  await rm(getStoragePath(lost.storageKey as string));
  const jobId = await queue("restore.reconcile");
  await sql(
    `ALTER TABLE "File" ADD CONSTRAINT "test_no_missing" CHECK ("storageStatus" <> 'missing') NOT VALID`,
  );
  try {
    await runDueJobs();
    await runJobs();
  } finally {
    await sql(`ALTER TABLE "File" DROP CONSTRAINT "test_no_missing"`);
  }
  expect(await row("BackgroundJob", jobId)).toMatchObject({
    status: "dead",
    attemptCount: 2,
  });
  expect(await readLatestRestoreReconciliationRun()).toMatchObject({
    backgroundJobId: jobId,
    status: "failed",
    completedAt: expect.any(Date),
    lastError: expect.stringContaining("test_no_missing"),
  });
});

it("plans each repeating job once and lists the jobs page by page", async () => {
  await sql(
    `UPDATE "Instance" SET "createdAt" = '2026-01-01T00:20:00', "lastUpdateCheckAt" = $1`,
    [new Date().toISOString()],
  );
  await schedulePeriodicJobs();
  await schedulePeriodicJobs();
  const planned = await rows("BackgroundJob");
  expect(new Set(planned.map((job) => job.kind)).size).toBe(planned.length);
  const check = planned.find((job) => job.kind === "update.check")!;
  expect(new Date(String(check.runAt)).getUTCMinutes()).toBe(20);

  const [first, second] = planned.map((job) => job.id as string);
  await sql(`UPDATE "BackgroundJob" SET status = 'failed' WHERE id = $1`, [
    first,
  ]);
  await sql(`UPDATE "BackgroundJob" SET "updatedAt" = $1`, [
    daysAgo(1).toISOString(),
  ]);
  await sql(`UPDATE "BackgroundJob" SET "updatedAt" = $1 WHERE id = $2`, [
    new Date().toISOString(),
    second,
  ]);
  const page = await listAdminBackgroundJobs({ limit: 2 });
  expect(page).toMatchObject({
    page: 1,
    pageCount: Math.ceil(planned.length / 2),
    totalCount: planned.length,
    hasNextPage: true,
    hasPreviousPage: false,
    availableKinds: planned.map((job) => job.kind as string).sort(),
    statusCounts: {
      queued: planned.length - 1,
      failed: 1,
      running: 0,
      total: planned.length,
    },
  });
  expect(page.items).toHaveLength(2);
  expect(page.items[0]!.id).toBe(second);

  const seen: string[] = [];
  let cursor: string | null = null;
  do {
    const next = await listAdminBackgroundJobs({ limit: 2, cursor });
    seen.push(...next.items.map((job) => job.id));
    cursor = next.nextCursor;
  } while (cursor);
  const rest = planned
    .map((job) => job.id as string)
    .filter((id) => id !== second)
    .sort()
    .reverse();
  expect(seen).toEqual([second, ...rest]);
  expect(
    (await listAdminBackgroundJobs({ status: ["failed", "dead"] })).items,
  ).toMatchObject([{ id: first }]);
  expect(
    (await listAdminBackgroundJobs({ cursor: "missing", limit: 2 })).items,
  ).toEqual([]);
});

it("shows a stopped worker as stopped", async () => {
  await registerWorkerInstance({
    id: "second-worker",
    hostname: "test-host",
    pid: 2,
  });
  await markWorkerInstanceStopped({ id: "second-worker" });
  expect(
    (await listWorkerInstances()).find(({ id }) => id === "second-worker"),
  ).toMatchObject({ status: "stopped", stoppedAt: expect.any(Date) });
  // The same worker starting again is no longer stopped.
  await registerWorkerInstance({
    id: "second-worker",
    hostname: "new-host",
    pid: 3,
  });
  expect(
    (await listWorkerInstances()).find(({ id }) => id === "second-worker"),
  ).toMatchObject({ status: "starting", hostname: "new-host", pid: 3 });
});
