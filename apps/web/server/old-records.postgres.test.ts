import { randomUUID } from "node:crypto";
import { expect, it } from "vite-plus/test";
import { getDb, sql, toJson } from "@staaash/db/client";
import { pruneOldRecords } from "../../worker/src/handlers/staging-cleanup.js";
import { MEDIA_DERIVATIVE_GENERATE_JOB_KIND } from "@staaash/db/jobs";
import {
  buildDerivativeDedupeKey,
  DERIVATIVE_KIND_PREVIEW,
  DERIVATIVE_PROFILE_OF,
} from "@staaash/db/media-derivatives";
import { getPrivatePreviewStatus } from "./files/derivative-status";
import { countRows } from "./count-rows.test-helper";

const db = getDb();
const DAY = 86_400_000;
const now = new Date();
const daysAgo = (days: number) => new Date(now.getTime() - days * DAY);

const createJob = async (
  kind: string,
  status: "succeeded" | "cancelled" | "failed" | "dead" | "queued",
  ageDays: number,
) => {
  const job = await db
    .insertInto("BackgroundJob")
    .values({ kind, status, payloadJson: toJson({}) })
    .returning("id")
    .executeTakeFirstOrThrow();
  await db
    .insertInto("BackgroundJobEvent")
    .values([
      { jobId: job.id, type: "queued" },
      { jobId: job.id, type: status },
    ])
    .execute();
  await sql`UPDATE "BackgroundJob" SET "updatedAt" = ${daysAgo(ageDays)} WHERE id = ${job.id}`.execute(
    db,
  );
  return job.id;
};

it("deletes finished runs but keeps failures, recent runs and the last run of a kind", async () => {
  const kind = `test.${randomUUID()}`;
  const oldSucceeded = await createJob(kind, "succeeded", 9);
  const recentSucceeded = await createJob(kind, "succeeded", 2);
  const oldCancelled = await createJob(kind, "cancelled", 31);
  const recentCancelled = await createJob(kind, "cancelled", 10);
  const oldFailed = await createJob(kind, "failed", 400);
  const oldDead = await createJob(kind, "dead", 400);
  const oldQueued = await createJob(kind, "queued", 400);
  const loneKind = `test.${randomUUID()}`;
  const lastRunOfKind = await createJob(loneKind, "succeeded", 400);

  await pruneOldRecords(now);

  const left = await db
    .selectFrom("BackgroundJob")
    .select("id")
    .where("kind", "in", [kind, loneKind])
    .execute();
  expect(left.map((job) => job.id).sort()).toEqual(
    [
      recentSucceeded,
      recentCancelled,
      oldFailed,
      oldDead,
      oldQueued,
      lastRunOfKind,
    ].sort(),
  );
  expect(
    await countRows(
      db
        .selectFrom("BackgroundJobEvent")
        .where("jobId", "in", [oldSucceeded, oldCancelled]),
    ),
  ).toBe(0);
});

it("deletes sign-ins that no longer work, unless an open app window needs them", async () => {
  const id = randomUUID();
  await db
    .insertInto("User")
    .values({ id, email: `${id}@old-records.test`, storageId: id })
    .execute();
  const session = (name: string, data: object = {}) =>
    db
      .insertInto("Session")
      .values({
        userId: id,
        tokenHash: `${id}:${name}`,
        expiresAt: new Date(now.getTime() + DAY),
        ...data,
      })
      .returningAll()
      .executeTakeFirstOrThrow();
  const active = await session("active");
  await session("revoked", { revokedAt: daysAgo(1) });
  await session("expired", { expiresAt: daysAgo(1) });
  const expiredDevice = await session("device", { expiresAt: daysAgo(1) });
  const appWindow = await session("window", {
    deviceSessionId: expiredDevice.id,
  });

  await pruneOldRecords(now);

  const left = await db
    .selectFrom("Session")
    .select("id")
    .where("userId", "=", id)
    .execute();
  expect(left.map((row) => row.id).sort()).toEqual(
    [active.id, expiredDevice.id, appWindow.id].sort(),
  );
});

it("keeps the newest restore checks and live workers", async () => {
  const runs = Array.from({ length: 25 }, (_, i) => ({
    status: "succeeded" as const,
    createdAt: new Date(now.getTime() + (i + 1) * 1000),
  }));
  await db.insertInto("RestoreReconciliationRun").values(runs).execute();
  const running = await db
    .insertInto("RestoreReconciliationRun")
    .values({ status: "running", createdAt: daysAgo(400) })
    .returningAll()
    .executeTakeFirstOrThrow();
  const gone = randomUUID();
  const live = randomUUID();
  await db
    .insertInto("WorkerInstance")
    .values([
      {
        id: gone,
        hostname: "old",
        pid: 1,
        status: "stopped",
        lastHeartbeatAt: daysAgo(31),
      },
      {
        id: live,
        hostname: "new",
        pid: 2,
        status: "running",
        lastHeartbeatAt: now,
      },
    ])
    .execute();

  await pruneOldRecords(now);

  const left = await db
    .selectFrom("RestoreReconciliationRun")
    .select(["id", "createdAt"])
    .orderBy("createdAt")
    .execute();
  expect(left.map((run) => run.id)).toContain(running.id);
  expect(left.filter((run) => run.id !== running.id)).toHaveLength(20);
  expect(left.at(-20)?.createdAt).toEqual(runs[5]!.createdAt);
  expect(
    (
      await db
        .selectFrom("WorkerInstance")
        .select("id")
        .where("id", "in", [gone, live])
        .execute()
    ).map((worker) => worker.id),
  ).toEqual([live]);
});

it("keeps a working preview ready after its successful run is pruned", async () => {
  const id = randomUUID();
  await db
    .insertInto("User")
    .values({ id, email: `${id}@old-records.test`, storageId: id })
    .execute();
  const file = await db
    .insertInto("File")
    .values({
      ownerUserId: id,
      originalName: "clip.mp4",
      storageKey: `files/${id}/clip.mp4`,
      mimeType: "video/mp4",
      sizeBytes: 1n,
    })
    .returningAll()
    .executeTakeFirstOrThrow();
  const profile = DERIVATIVE_PROFILE_OF[DERIVATIVE_KIND_PREVIEW];
  const dedupeKey = buildDerivativeDedupeKey(
    file.id,
    DERIVATIVE_KIND_PREVIEW,
    profile,
  );
  const job = (status: "dead" | "queued", createdAt: Date) =>
    db
      .insertInto("BackgroundJob")
      .values({
        kind: MEDIA_DERIVATIVE_GENERATE_JOB_KIND,
        status,
        dedupeKey,
        payloadJson: toJson({}),
        createdAt,
      })
      .returningAll()
      .executeTakeFirstOrThrow();
  // Two tries gave up; a retry of the first one worked, and its run is gone.
  const first = await job("dead", daysAgo(10));
  await job("dead", daysAgo(9));
  await db
    .insertInto("MediaDerivative")
    .values({
      fileId: file.id,
      kind: DERIVATIVE_KIND_PREVIEW,
      profile,
      status: "ready",
      generatedAt: first.createdAt,
    })
    .execute();
  expect((await getPrivatePreviewStatus(file.id)).status).toBe("ready");

  // An admin retries the first run again; it keeps its old start time.
  await db
    .updateTable("BackgroundJob")
    .set({ status: "queued" })
    .where("id", "=", first.id)
    .returning("id")
    .executeTakeFirstOrThrow();
  expect((await getPrivatePreviewStatus(file.id)).status).toBe("queued");
});
