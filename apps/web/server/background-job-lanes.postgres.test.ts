import { randomUUID } from "node:crypto";
import { beforeEach, expect, it } from "vite-plus/test";
import { getDb, toJson } from "@staaash/db/client";
import {
  type BackgroundJobLane,
  ensureBackgroundJobScheduled,
  claimDueBackgroundJob,
  registerWorkerInstance,
  renewBackgroundJobLease,
  markBackgroundJobSucceeded,
  cancelBackgroundJob,
  retryBackgroundJob,
} from "@staaash/db/jobs";
import { countRows } from "./count-rows.test-helper";

const db = getDb();
const now = new Date();
let queueName: string;
beforeEach(() => {
  queueName = randomUUID();
});

const claim = (workerId: string, lane?: BackgroundJobLane) =>
  claimDueBackgroundJob({ workerId, lane, queueName, now });

const succeed = (jobId: string, workerId: string) =>
  markBackgroundJobSucceeded({ jobId, workerId, now });

async function addWorker() {
  const id = randomUUID();
  await registerWorkerInstance({ id, hostname: "test", pid: 1 });
  return id;
}

// The lease ran out while the job was still marked as running.
const expireLease = (id: string, lockedBy: string) =>
  db
    .updateTable("BackgroundJob")
    .set({
      status: "running",
      lockedBy,
      leaseExpiresAt: new Date(now.getTime() - 1),
    })
    .where("id", "=", id)
    .returning("id")
    .executeTakeFirstOrThrow();

it("keeps archive lanes separate through competing claims, expiry and retry", async () => {
  const ids = ["large", "small", "cleanup", "future"].map(() => randomUUID());
  const [large, small, cleanup, future] = ids;
  await db
    .insertInto("BackgroundJob")
    .values(
      ids.map((id, i) => ({
        id,
        queueName,
        kind: i === 2 ? "zip.archive.cleanup" : "zip.archive.generate",
        priority: i === 0 ? 0 : 1,
        payloadJson: toJson({}),
        runAt: new Date(now.getTime() + (i === 3 ? 60_000 : -1000)),
      })),
    )
    .execute();
  const workers = [await addWorker(), await addWorker(), await addWorker()];
  const claims = await Promise.all(
    workers.slice(0, 2).map((workerId) => claim(workerId, "small-archive")),
  );
  expect(claims.filter(Boolean)).toHaveLength(1);
  const claimed = claims.find((job) => job !== null)!;
  expect(claimed.id).toBe(small);
  await renewBackgroundJobLease({
    jobId: small,
    workerId: claimed.lockedBy!,
    now,
  });
  expect(await claim(workers[1], "small-archive")).toBeNull();

  const general = await claim(workers[2]);
  expect(general?.id).toBe(cleanup);
  await succeed(cleanup, workers[2]);
  expect((await claim(workers[2]))?.id).toBe(large);

  await expireLease(small, claimed.lockedBy!);
  const reclaimed = await claim(workers[1], "small-archive");
  expect(reclaimed).toMatchObject({ id: small, attemptCount: 2 });
  await expect(
    renewBackgroundJobLease({ jobId: small, workerId: workers[2], now }),
  ).rejects.toThrow("could not be renewed");
  await cancelBackgroundJob({ jobId: small, actorUserId: "test-owner", now });
  await retryBackgroundJob({ jobId: small, actorUserId: "test-owner", now });
  expect(await claim(workers[2])).toBeNull();
  expect((await claim(workers[0], "small-archive"))?.id).toBe(small);
  expect(
    (
      await db
        .selectFrom("BackgroundJob")
        .selectAll()
        .where("id", "=", future)
        .executeTakeFirstOrThrow()
    ).attemptCount,
  ).toBe(0);
});

it("keeps small media exclusive, including queued jobs, malformed payloads and expired owners", async () => {
  const payloads = [
    { kind: "thumbnail" },
    { kind: "poster" },
    { kind: "preview" },
    {},
    { kind: "unknown" },
    { kind: null },
  ];
  const ids = payloads.map(() => randomUUID());
  await db
    .insertInto("BackgroundJob")
    .values(
      payloads.map((payloadJson, i) => ({
        id: ids[i],
        queueName,
        kind: "media.derivative.generate",
        payloadJson: toJson(payloadJson),
        runAt: new Date(now.getTime() - 1000 + i),
      })),
    )
    .execute();
  const workers = [await addWorker(), await addWorker()];
  const claims = await Promise.all(
    workers.map((workerId) => claim(workerId, "small-media")),
  );
  const claimed = claims.filter((job) => job !== null);
  expect(new Set(claimed.map((job) => job.id)).size).toBe(claimed.length);
  expect(claimed.length).toBeGreaterThan(0);
  expect(
    claimed.every((job) => ids.slice(0, 2).some((id) => id === job.id)),
  ).toBe(true);
  for (const job of claimed) await succeed(job.id, job.lockedBy!);
  // A losing claim retries through the normal runner loop.
  let remaining = await claim(workers[0], "small-media");
  if (remaining) await succeed(remaining.id, workers[0]);
  expect(await claim(workers[1], "small-media")).toBeNull();
  const general: string[] = [];
  for (let i = 0; i < 4; i++) {
    const job = await claim(workers[0]);
    expect(job).not.toBeNull();
    general.push(job!.id);
    await succeed(job!.id, workers[0]);
  }
  expect(general).toEqual(ids.slice(2));
  await expireLease(ids[0], workers[0]);
  remaining = await claim(workers[1], "small-media");
  expect(remaining).toMatchObject({ id: ids[0], lockedBy: workers[1] });
  await expect(
    renewBackgroundJobLease({ jobId: ids[0], workerId: workers[0], now }),
  ).rejects.toThrow("could not be renewed");
  await cancelBackgroundJob({ jobId: ids[0], actorUserId: "test-owner", now });
  await retryBackgroundJob({ jobId: ids[0], actorUserId: "test-owner", now });
  expect(await claim(workers[0])).toBeNull();
  expect((await claim(workers[0], "small-media"))?.id).toBe(ids[0]);
});

it("queues thumbnail bursts without losing jobs or duplicating a shared request", async () => {
  for (let batch = 0; batch < 4; batch++) {
    const jobs = await Promise.all(
      Array.from({ length: 5 }, (_, index) =>
        ensureBackgroundJobScheduled({
          kind: "media.derivative.generate",
          queueName,
          dedupeKey: `${queueName}-${batch}-${index}`,
          runAt: new Date(),
          payloadJson: {
            fileId: "burst",
            kind: "thumbnail",
            profile: "thumb-480",
            reason: "first-view",
          },
        }),
      ),
    );
    expect(new Set(jobs.map(({ job }) => job.id)).size).toBe(5);
  }
  const same = await Promise.all(
    Array.from({ length: 5 }, () =>
      ensureBackgroundJobScheduled({
        kind: "media.derivative.generate",
        queueName,
        dedupeKey: `${queueName}-same`,
        runAt: new Date(),
        payloadJson: {
          fileId: "same",
          kind: "thumbnail",
          profile: "thumb-480",
          reason: "first-view",
        },
      }),
    ),
  );
  expect(new Set(same.map(({ job }) => job.id)).size).toBe(1);
  expect(
    await countRows(
      db.selectFrom("BackgroundJob").where("queueName", "=", queueName),
    ),
  ).toBe(21);
});

it("marks a zip failed when its job is cancelled, so asking again queues it", async () => {
  const userId = randomUUID();
  await db
    .insertInto("User")
    .values({
      id: userId,
      email: `${userId}@jobs.test`,
      storageId: userId,
      passwordHash: "test-only",
    })
    .execute();
  const archive = (key: string) =>
    db
      .insertInto("ZipArchive")
      .values({
        userId,
        contentKey: `${userId}:${key}`,
        idsJson: toJson([]),
        status: "queued",
        expiresAt: new Date(Date.now() + 86_400_000),
      })
      .returningAll()
      .executeTakeFirstOrThrow();
  const [cancelled, other] = [await archive("a"), await archive("b")];
  const job = await db
    .insertInto("BackgroundJob")
    .values({
      queueName: randomUUID(),
      kind: "zip.archive.generate",
      payloadJson: toJson({ archiveId: cancelled.id }),
    })
    .returningAll()
    .executeTakeFirstOrThrow();

  await cancelBackgroundJob({ jobId: job.id, actorUserId: "test-owner" });

  const status = async (id: string) =>
    (
      await db
        .selectFrom("ZipArchive")
        .selectAll()
        .where("id", "=", id)
        .executeTakeFirstOrThrow()
    ).status;
  expect(await status(cancelled.id)).toBe("failed");
  expect(await status(other.id)).toBe("queued");
});

it("gives reading file text its own lane", async () => {
  const [text, cleanup] = [randomUUID(), randomUUID()];
  await db
    .insertInto("BackgroundJob")
    .values(
      [
        { id: text, kind: "file.text.read" },
        { id: cleanup, kind: "staging.cleanup" },
      ].map((job) => ({
        ...job,
        queueName,
        payloadJson: toJson({}),
        runAt: new Date(now.getTime() - 1000),
      })),
    )
    .execute();
  const workerId = await addWorker();

  const general = await claim(workerId);
  expect(general?.id).toBe(cleanup);
  expect(await claim(workerId)).toBeNull();
  expect((await claim(workerId, "text"))?.id).toBe(text);
});
