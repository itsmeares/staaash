import { setTimeout as delay } from "node:timers/promises";

import { getPostgresPool } from "@staaash/db/client";
import {
  BACKGROUND_JOB_LEASE_MS,
  BACKGROUND_JOB_RETRY_DELAY_MS,
  cancelBackgroundJob,
  claimDueBackgroundJob,
  dismissBackgroundJob,
  ensureBackgroundJobScheduled,
  getQueueOperationalSummary,
  listBackgroundJobEvents,
  markBackgroundJobFailed,
  markBackgroundJobSucceeded,
  markBackgroundJobTerminal,
  renewBackgroundJobLease,
  retryBackgroundJob,
  scheduleZipArchiveGenerate,
} from "@staaash/db/jobs";
import { beforeEach, expect, it } from "vite-plus/test";

import { insert, row, rows, sql } from "./plain-sql.test-helper";

const MB = 1024n * 1024n;
const now = new Date("2026-04-01T12:00:00.000Z");
const at = (ms: number) => new Date(now.getTime() + ms);
const owner = { actorUserId: "owner-1", now };

const addJob = (id: string, values: Record<string, unknown> = {}) =>
  insert("BackgroundJob", {
    id,
    kind: "staging.cleanup",
    payloadJson: {},
    runAt: now,
    ...values,
  });
const running = { status: "running", lockedBy: "worker-1", attemptCount: 1 };
const job = async (id: string) => (await row("BackgroundJob", id))!;
const eventsOf = async (jobId: string) =>
  (await listBackgroundJobEvents({ jobId })).map((event) => event.type);

/** Changes the job after the action has read it and before it can write. */
const changedMeanwhile = async <T>(
  change: string,
  action: () => Promise<T>,
) => {
  const other = await getPostgresPool().connect();
  try {
    await other.query("BEGIN");
    await other.query(`UPDATE "BackgroundJob" SET ${change}`);
    const result = action().then(
      (value) => ({ value }),
      (error: unknown) => ({ error }),
    );
    let waiting = false;
    while (!waiting) {
      await delay(10);
      [{ waiting }] = await sql<{ waiting: boolean }>(
        `SELECT EXISTS (SELECT 1 FROM pg_stat_activity
           WHERE datname = current_database() AND wait_event_type = 'Lock') AS waiting`,
      );
    }
    await other.query("COMMIT");
    const settled = await result;
    if ("error" in settled) throw settled.error;
    return settled.value;
  } finally {
    await other.query("ROLLBACK");
    other.release();
  }
};

beforeEach(async () => {
  await sql(`DELETE FROM "BackgroundJob"`);
  await sql(`DELETE FROM "WorkerInstance"`);
});

it.each([
  { sourceSizeBytes: 0n, fileCount: 1, lane: "small-archive" },
  { sourceSizeBytes: 8n * MB, fileCount: 32, lane: "small-archive" },
  { sourceSizeBytes: 8n * MB + 1n, fileCount: 1, lane: "general" },
  { sourceSizeBytes: 1n, fileCount: 33, lane: "general" },
  { sourceSizeBytes: undefined, fileCount: 1, lane: "general" },
  { sourceSizeBytes: 1n, fileCount: undefined, lane: "general" },
  { sourceSizeBytes: 0n, fileCount: 0, lane: "general" },
  { sourceSizeBytes: 1n, fileCount: 1, folderCount: 1, lane: "general" },
] as const)(
  "sends a zip with $fileCount files and $sourceSizeBytes bytes to $lane",
  async ({ lane, ...size }) => {
    const queued = await scheduleZipArchiveGenerate({
      archiveId: "archive",
      ...size,
      now,
    });
    const claim = (from: "general" | "small-archive") =>
      claimDueBackgroundJob({ workerId: "worker-1", lane: from, now });
    expect(
      await claim(lane === "general" ? "small-archive" : "general"),
    ).toBeNull();
    expect(await claim(lane)).toMatchObject({ id: queued.job.id });
  },
);

it("keeps a small zip in its lane after a failure, a cancel and a retry", async () => {
  await addJob("small", {
    ...running,
    kind: "zip.archive.generate",
    priority: 1,
  });
  const claim = (lane: "general" | "small-archive") =>
    claimDueBackgroundJob({ workerId: "worker-1", lane, now });
  await markBackgroundJobFailed({
    jobId: "small",
    workerId: "worker-1",
    errorMessage: "temporary failure",
    now,
  });
  expect(await claim("small-archive")).toBeNull();
  await cancelBackgroundJob({ jobId: "small", ...owner });
  await retryBackgroundJob({ jobId: "small", ...owner });
  expect(await claim("general")).toBeNull();
  expect(await claim("small-archive")).toMatchObject({
    id: "small",
    attemptCount: 2,
  });
});

it("queues new work when the old run lost its worker", async () => {
  await addJob("lost", {
    ...running,
    lockedAt: at(-BACKGROUND_JOB_LEASE_MS - 1),
  });
  expect(
    await ensureBackgroundJobScheduled({
      kind: "staging.cleanup",
      runAt: now,
      now,
    }),
  ).toMatchObject({ created: true });
  expect(await rows("BackgroundJob")).toHaveLength(2);
});

it("gives a job that lost its worker to one new worker only", async () => {
  await addJob("lost", {
    ...running,
    attemptCount: 0,
    lockedAt: at(-BACKGROUND_JOB_LEASE_MS - 1),
  });
  const claims = await Promise.all(
    ["worker-2", "worker-3", "worker-4"].map((workerId) =>
      claimDueBackgroundJob({ workerId, now }),
    ),
  );
  expect(claims.filter(Boolean)).toHaveLength(1);
  expect(await job("lost")).toMatchObject({
    status: "running",
    attemptCount: 1,
  });
});

it("tries a failed job again later, and gives up after its last try", async () => {
  await addJob("again", { ...running, maxAttempts: 3 });
  await addJob("last", { ...running, attemptCount: 3, maxAttempts: 3 });
  expect(
    await markBackgroundJobFailed({
      jobId: "again",
      errorMessage: "retry me",
      now,
    }),
  ).toMatchObject({ status: "queued", lastError: "retry me" });
  await markBackgroundJobFailed({
    jobId: "last",
    errorMessage: "done retrying",
    now,
  });
  const again = await job("again");
  const wait = Date.parse(again.runAt as string) - now.getTime();
  expect(wait).toBeGreaterThanOrEqual(BACKGROUND_JOB_RETRY_DELAY_MS * 0.8);
  expect(wait).toBeLessThanOrEqual(BACKGROUND_JOB_RETRY_DELAY_MS * 1.2);
  expect(await job("last")).toMatchObject({
    status: "dead",
    lastError: "done retrying",
  });
});

it.each([{ dedupeKey: "staging:tenant-1" }, { dedupeKey: null }])(
  "queues the same work once, even when many ask at the same moment",
  async ({ dedupeKey }) => {
    const ask = () =>
      ensureBackgroundJobScheduled({
        kind: "update.check",
        runAt: now,
        dedupeKey,
        now,
      });
    const results = await Promise.all(Array.from({ length: 6 }, ask));
    expect(results.filter((result) => result.created)).toHaveLength(1);
    expect(await ask()).toMatchObject({ created: false });
    expect(await rows("BackgroundJob")).toHaveLength(1);
  },
);

it("takes the job that has been due the longest, whatever its kind", async () => {
  await addJob("cleanup");
  await addJob("update", { kind: "update.check", runAt: at(-1000) });
  expect(
    await claimDueBackgroundJob({ workerId: "worker-1", now }),
  ).toMatchObject({ id: "update", kind: "update.check" });
});

it("stops a job for good when trying again cannot help", async () => {
  await addJob("broken", { ...running, lockedAt: now });
  expect(
    await markBackgroundJobTerminal({
      jobId: "broken",
      errorMessage: "non-retryable failure",
    }),
  ).toMatchObject({
    status: "failed",
    lockedAt: null,
    lockedBy: null,
    lastError: "non-retryable failure",
    runAt: now,
  });
});

it("lets only its own worker renew or finish a job", async () => {
  await addJob("mine", running);
  const until = await renewBackgroundJobLease({
    jobId: "mine",
    workerId: "worker-1",
    now,
  });
  expect(Date.parse((await job("mine")).leaseExpiresAt as string)).toBe(
    until.getTime(),
  );
  const other = { jobId: "mine", workerId: "worker-2", now };
  await expect(renewBackgroundJobLease(other)).rejects.toThrow(
    "could not be renewed",
  );
  await expect(markBackgroundJobSucceeded(other)).rejects.toThrow(
    "could not be marked succeeded",
  );
  expect(await job("mine")).toMatchObject({ status: "running" });
});

it("cancels a waiting job and queues it again", async () => {
  await addJob("job");
  await cancelBackgroundJob({ jobId: "job", ...owner });
  expect(await job("job")).toMatchObject({
    status: "cancelled",
    cancelledByUserId: "owner-1",
    lastError: "Cancelled by admin.",
  });
  await retryBackgroundJob({ jobId: "job", ...owner });
  expect(await job("job")).toMatchObject({
    status: "queued",
    cancelledByUserId: null,
    lastError: null,
  });
});

it("dismisses a dead job once and leaves running ones alone", async () => {
  await addJob("dead", { status: "dead", lastError: "File gone." });
  await addJob("busy", running);
  expect(await dismissBackgroundJob({ jobId: "busy", ...owner })).toMatchObject(
    { status: "running", actionApplied: false },
  );
  await dismissBackgroundJob({ jobId: "dead", ...owner });
  expect(await job("dead")).toMatchObject({
    status: "cancelled",
    cancelledByUserId: "owner-1",
  });
  expect(await dismissBackgroundJob({ jobId: "dead", ...owner })).toMatchObject(
    { actionApplied: false },
  );
  expect(
    await retryBackgroundJob({ jobId: "dead", ...owner, failedOnly: true }),
  ).toMatchObject({ status: "cancelled", actionApplied: false });
  expect(await eventsOf("dead")).toEqual(["dismissed"]);
  await retryBackgroundJob({ jobId: "dead", ...owner });
  expect(await job("dead")).toMatchObject({ status: "queued" });
});

const failJob = () =>
  markBackgroundJobFailed({
    jobId: "race",
    workerId: "worker-1",
    errorMessage: "Source blocked",
    now,
  });

it("does not dismiss a job that a worker queued again meanwhile", async () => {
  await addJob("race", { status: "failed" });
  expect(
    await changedMeanwhile(`status = 'queued'`, () =>
      dismissBackgroundJob({ jobId: "race", ...owner }),
    ),
  ).toMatchObject({ status: "queued", actionApplied: false });
  expect(await eventsOf("race")).toEqual([]);
});

it("keeps a cancel that lands while the worker reports a failure", async () => {
  await addJob("race", running);
  await expect(
    changedMeanwhile(`status = 'cancelled'`, failJob),
  ).rejects.toThrow("changed while failing");
  expect(await job("race")).toMatchObject({ status: "cancelled" });
  expect(await eventsOf("race")).toEqual([]);
});

it("does not let an old failure end the same worker's next try", async () => {
  await addJob("race", running);
  await expect(changedMeanwhile(`"attemptCount" = 2`, failJob)).rejects.toThrow(
    "changed while failing",
  );
  expect(await job("race")).toMatchObject({
    status: "running",
    attemptCount: 2,
    lastError: null,
  });
  expect(await eventsOf("race")).toEqual([]);
});

it.each([
  { attemptCount: 1, status: "queued" },
  { attemptCount: 5, status: "dead" },
])(
  "records that try $attemptCount failed even when its lease was just renewed",
  async ({ attemptCount, status }) => {
    await addJob("race", { ...running, attemptCount });
    expect(
      await changedMeanwhile(`"leaseExpiresAt" = now()`, failJob),
    ).toMatchObject({ status, lastError: "Source blocked" });
  },
);

it("sums up the queue and its workers", async () => {
  await insert("WorkerInstance", {
    id: "worker-1",
    hostname: "host",
    pid: 1,
    status: "starting",
    lastHeartbeatAt: at(-3 * 60 * 1000),
  });
  await addJob("queued");
  await addJob("future", { runAt: at(15 * 60 * 1000) });
  await addJob("dead", { status: "dead" });
  await addJob("lost", { ...running, lockedAt: at(-2 * 60 * 1000) });
  await cancelBackgroundJob({ jobId: "queued", ...owner });
  const summary = await getQueueOperationalSummary({ now });
  expect(await eventsOf("queued")).toEqual(["cancelled"]);
  expect(summary).toMatchObject({
    statusCounts: { cancelled: 1, queued: 1 },
    oldestDueQueuedAgeSeconds: null,
    nextQueuedRunAt: at(15 * 60 * 1000),
    dead: 1,
    staleRunning: 1,
    workers: [{ status: "stale" }],
  });
});
