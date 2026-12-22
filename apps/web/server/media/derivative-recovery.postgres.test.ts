import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vite-plus/test";
import { getDb, sql, toJson } from "@staaash/db/client";
import {
  cancelBackgroundJob,
  dismissBackgroundJob,
  markBackgroundJobFailed,
  markBackgroundJobTerminal,
  recoverOrphanedDerivativeGenerations,
  retryBackgroundJob,
} from "@staaash/db/jobs";
import { buildDerivativeDedupeKey } from "@staaash/db/media-derivatives";
import { countRows } from "../count-rows.test-helper";

const old = new Date(Date.now() - 120_000);
// An update that sets the date a row already has counts as not setting it.
const older = new Date(old.getTime() - 1);

async function generation(kind: "thumbnail" | "preview" = "thumbnail") {
  const db = getDb();
  const profile = kind === "thumbnail" ? "thumb-480" : "preview-1080p";
  const user = await db
    .insertInto("User")
    .values({
      email: `${randomUUID()}@derivative.test`,
      storageId: randomUUID(),
      passwordHash: "fake",
    })
    .returningAll()
    .executeTakeFirstOrThrow();
  const file = await db
    .insertInto("File")
    .values({
      ownerUserId: user.id,
      originalName: "photo.jpg",
      storageKey: `files/${user.storageId}/photo.jpg`,
      mimeType: "image/jpeg",
      sizeBytes: 10n,
    })
    .returningAll()
    .executeTakeFirstOrThrow();
  const job = await db
    .insertInto("BackgroundJob")
    .values({
      kind: "media.derivative.generate",
      status: "running",
      lockedBy: "fake-worker",
      attemptCount: 5,
      maxAttempts: 5,
      dedupeKey: buildDerivativeDedupeKey(file.id, kind, profile),
      payloadJson: toJson({ fileId: file.id, kind, profile }),
    })
    .returningAll()
    .executeTakeFirstOrThrow();
  const derivative = await db
    .insertInto("MediaDerivative")
    .values({
      fileId: file.id,
      kind,
      profile,
      status: "processing",
      generationJobId: job.id,
      updatedAt: old,
    })
    .returningAll()
    .executeTakeFirstOrThrow();
  const read = () =>
    db
      .selectFrom("MediaDerivative")
      .selectAll()
      .where("id", "=", derivative.id)
      .executeTakeFirstOrThrow();
  return { db, user, file, job, derivative, read };
}

it.each(["terminal", "dead", "non-retryable"])(
  "settles an owned preview after %s failure",
  async (action) => {
    const { db, file, job, derivative, read } = await generation(
      action === "terminal" ? "thumbnail" : "preview",
    );
    const input = {
      jobId: job.id,
      workerId: "fake-worker",
      errorMessage: "Storage is busy",
    };
    if (action === "terminal") await markBackgroundJobTerminal(input);
    else
      await markBackgroundJobFailed({
        ...input,
        retryable: action !== "non-retryable",
      });
    expect(await read()).toMatchObject({
      status: "failed",
      error: "Storage is busy",
    });
    await db
      .updateTable("MediaDerivative")
      .set({ updatedAt: old })
      .where("id", "=", derivative.id)
      .returning("id")
      .executeTakeFirstOrThrow();
    await recoverOrphanedDerivativeGenerations();
    expect(await read()).toMatchObject({
      status: "failed",
      error: "Storage is busy",
    });
    expect(
      await db
        .selectFrom("File")
        .selectAll()
        .where("id", "=", file.id)
        .executeTakeFirstOrThrow(),
    ).toMatchObject({ storageKey: file.storageKey, sizeBytes: file.sizeBytes });
    await dismissBackgroundJob({ jobId: job.id, actorUserId: "fake-owner" });
    // Dismissal does not silently retry a genuine conversion failure.
    expect(await read()).toMatchObject({
      status: "failed",
      error: "Storage is busy",
    });
  },
);

it("rolls the job and history back if its preview cannot be settled", async () => {
  const { db, job, read } = await generation();
  await sql
    .raw(
      `ALTER TABLE "MediaDerivative" ADD CONSTRAINT "test_derivative_failure" CHECK (status <> 'failed') NOT VALID`,
    )
    .execute(db);
  try {
    await expect(
      markBackgroundJobTerminal({
        jobId: job.id,
        workerId: "fake-worker",
        errorMessage: "Stopped",
      }),
    ).rejects.toThrow("test_derivative_failure");
    expect(
      await db
        .selectFrom("BackgroundJob")
        .selectAll()
        .where("id", "=", job.id)
        .executeTakeFirstOrThrow(),
    ).toMatchObject({ status: "running", lastError: null });
    expect(
      await countRows(
        db.selectFrom("BackgroundJobEvent").where("jobId", "=", job.id),
      ),
    ).toBe(0);
    expect(await read()).toMatchObject({ status: "processing" });
  } finally {
    await sql
      .raw(
        `ALTER TABLE "MediaDerivative" DROP CONSTRAINT "test_derivative_failure"`,
      )
      .execute(db);
  }
});

it("leaves a scheduled retry available and settles only after its final failure", async () => {
  const { db, job, read } = await generation();
  await db
    .updateTable("BackgroundJob")
    .set({ attemptCount: 1 })
    .where("id", "=", job.id)
    .returning("id")
    .executeTakeFirstOrThrow();
  await markBackgroundJobFailed({
    jobId: job.id,
    workerId: "fake-worker",
    errorMessage: "Storage is busy",
  });
  expect(
    await db
      .selectFrom("BackgroundJob")
      .selectAll()
      .where("id", "=", job.id)
      .executeTakeFirstOrThrow(),
  ).toMatchObject({ status: "queued" });
  expect(await read()).toMatchObject({ status: "processing" });
  await recoverOrphanedDerivativeGenerations();
  expect(await read()).toMatchObject({ status: "processing" });
});

it.each(["dismiss", "cancel"])(
  "clears an unfinished preview on %s without changing a ready one",
  async (action) => {
    const { db, job, derivative, read } = await generation();
    if (action === "dismiss")
      await db
        .updateTable("BackgroundJob")
        .set({ status: "dead" })
        .where("id", "=", job.id)
        .returning("id")
        .executeTakeFirstOrThrow();
    const run =
      action === "dismiss" ? dismissBackgroundJob : cancelBackgroundJob;
    await run({ jobId: job.id, actorUserId: "fake-owner" });
    expect(await read()).toMatchObject({ status: "stale", storageKey: null });
    await retryBackgroundJob({ jobId: job.id, actorUserId: "fake-owner" });
    await db
      .updateTable("MediaDerivative")
      .set({
        status: "ready",
        storageKey: `derivatives/${derivative.id}.jpg`,
        sizeBytes: 30n,
      })
      .where("id", "=", derivative.id)
      .returning("id")
      .executeTakeFirstOrThrow();
    if (action === "dismiss")
      await db
        .updateTable("BackgroundJob")
        .set({ status: "dead" })
        .where("id", "=", job.id)
        .returning("id")
        .executeTakeFirstOrThrow();
    await run({ jobId: job.id, actorUserId: "fake-owner" });
    expect(await read()).toMatchObject({
      status: "ready",
      storageKey: `derivatives/${derivative.id}.jpg`,
      sizeBytes: 30n,
    });
  },
);

it("does not settle another attempt's preview or let an old dismissal cancel a retry", async () => {
  const { db, job, derivative, read } = await generation();
  await db
    .updateTable("MediaDerivative")
    .set({ generationJobId: "new-attempt" })
    .where("id", "=", derivative.id)
    .returning("id")
    .executeTakeFirstOrThrow();
  await markBackgroundJobTerminal({
    jobId: job.id,
    workerId: "fake-worker",
    errorMessage: "Old failure",
  });
  expect(await read()).toMatchObject({
    status: "processing",
    generationJobId: "new-attempt",
  });
  await retryBackgroundJob({ jobId: job.id, actorUserId: "fake-owner" });
  expect(
    await dismissBackgroundJob({ jobId: job.id, actorUserId: "fake-owner" }),
  ).toMatchObject({ actionApplied: false, status: "queued" });
  expect(await read()).toMatchObject({
    status: "processing",
    generationJobId: "new-attempt",
  });
});

it.each([
  "preparing",
  "prepared",
  "running",
  "retrying",
  "metadata_committed",
  "finalizing",
  "recovery_required",
])("preserves publication owned by a %s journal", async (status) => {
  const { db, user, job, derivative, read } = await generation();
  const { id: mutationId } = await db
    .insertInto("StorageMutation")
    .values({
      kind: "derivative_publish",
      ownerUserId: user.id,
      status,
      idempotencyKey: `derivative-publish:${job.id}`,
      intentJson: toJson({}),
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  // Preparation can exist before its entity records do.
  if (status !== "preparing")
    await db
      .insertInto("StorageMutationEntity")
      .values({
        mutationId,
        entityType: "derivative",
        entityId: derivative.id,
        preRevision: 0,
        postRevision: 1,
      })
      .execute();
  await markBackgroundJobTerminal({
    jobId: job.id,
    workerId: "fake-worker",
    errorMessage: "Publication interrupted",
  });
  expect(await read()).toMatchObject({ status: "processing" });
  await dismissBackgroundJob({ jobId: job.id, actorUserId: "fake-owner" });
  await recoverOrphanedDerivativeGenerations();
  expect(await read()).toMatchObject({ status: "processing" });
});

it.each([
  "failed",
  "dead",
  "cancelled",
  "succeeded",
  "missing",
  "unlinked",
] as const)("recovers an old orphan with a %s job", async (status) => {
  const { db, job, derivative, read } = await generation();
  if (status === "missing" || status === "unlinked")
    await db
      .deleteFrom("BackgroundJob")
      .where("id", "=", job.id)
      .returning("id")
      .executeTakeFirstOrThrow();
  else
    await db
      .updateTable("BackgroundJob")
      .set({ status })
      .where("id", "=", job.id)
      .returning("id")
      .executeTakeFirstOrThrow();
  if (status === "unlinked")
    await db
      .updateTable("MediaDerivative")
      .set({ generationJobId: null, status: "queued", updatedAt: older })
      .where("id", "=", derivative.id)
      .returning("id")
      .executeTakeFirstOrThrow();
  await recoverOrphanedDerivativeGenerations();
  expect(await read()).toMatchObject({
    status: "stale",
    storageKey: null,
    error: null,
  });
});

it.each(["queued", "running", "dedupe", "payload", "recent", "ready"])(
  "preserves a %s generation during recovery",
  async (state) => {
    const { db, job, derivative, read } = await generation();
    if (state === "queued")
      await db
        .updateTable("BackgroundJob")
        .set({ status: "queued", runAt: new Date(Date.now() + 60_000) })
        .where("id", "=", job.id)
        .returning("id")
        .executeTakeFirstOrThrow();
    if (state === "running")
      await db
        .updateTable("BackgroundJob")
        .set({ leaseExpiresAt: new Date(0) })
        .where("id", "=", job.id)
        .returning("id")
        .executeTakeFirstOrThrow();
    if (state === "dedupe" || state === "payload") {
      await db
        .updateTable("MediaDerivative")
        .set({ generationJobId: null, updatedAt: older })
        .where("id", "=", derivative.id)
        .returning("id")
        .executeTakeFirstOrThrow();
      if (state === "payload")
        await db
          .updateTable("BackgroundJob")
          .set({ dedupeKey: null })
          .where("id", "=", job.id)
          .returning("id")
          .executeTakeFirstOrThrow();
    }
    if (state === "recent" || state === "ready") {
      await db
        .updateTable("BackgroundJob")
        .set({ status: "dead" })
        .where("id", "=", job.id)
        .returning("id")
        .executeTakeFirstOrThrow();
      await db
        .updateTable("MediaDerivative")
        .set(
          state === "recent"
            ? { updatedAt: new Date() }
            : { status: "ready", updatedAt: older },
        )
        .where("id", "=", derivative.id)
        .execute();
    }
    await recoverOrphanedDerivativeGenerations();
    expect(await read()).toMatchObject({
      status: state === "ready" ? "ready" : "processing",
    });
  },
);

it("keeps an unlinked old row while a publication entity still owns it", async () => {
  const { db, user, job, derivative, read } = await generation();
  const mutation = await db
    .insertInto("StorageMutation")
    .values({
      kind: "derivative_publish",
      status: "recovery_required",
      ownerUserId: user.id,
      intentJson: toJson({}),
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  await db
    .insertInto("StorageMutationEntity")
    .values({
      mutationId: mutation.id,
      entityType: "derivative",
      entityId: derivative.id,
      preRevision: 0,
      postRevision: 1,
    })
    .execute();
  await db
    .deleteFrom("BackgroundJob")
    .where("id", "=", job.id)
    .returning("id")
    .executeTakeFirstOrThrow();
  await db
    .updateTable("MediaDerivative")
    .set({ generationJobId: null, updatedAt: older })
    .where("id", "=", derivative.id)
    .returning("id")
    .executeTakeFirstOrThrow();
  await recoverOrphanedDerivativeGenerations();
  expect(await read()).toMatchObject({ status: "processing" });
  await db
    .updateTable("StorageMutation")
    .set({ status: "succeeded" })
    .where("id", "=", mutation.id)
    .returning("id")
    .executeTakeFirstOrThrow();
  await recoverOrphanedDerivativeGenerations();
  expect(await read()).toMatchObject({ status: "stale" });
});

it("rechecks a row changed by a newer attempt while recovery waits for its lock", async () => {
  const { db, job, derivative, read } = await generation();
  await db
    .updateTable("BackgroundJob")
    .set({ status: "dead" })
    .where("id", "=", job.id)
    .returning("id")
    .executeTakeFirstOrThrow();
  const newer = await db
    .insertInto("BackgroundJob")
    .values({
      kind: "media.derivative.generate",
      status: "running",
      payloadJson: toJson({}),
    })
    .returningAll()
    .executeTakeFirstOrThrow();
  let unlock!: () => void;
  let locked!: () => void;
  const held = new Promise<void>((resolve) => {
    locked = resolve;
  });
  const released = new Promise<void>((resolve) => {
    unlock = resolve;
  });
  const writer = db.transaction().execute(async (tx) => {
    (
      await sql`SELECT id FROM "MediaDerivative" WHERE id = ${derivative.id} FOR UPDATE`.execute(
        tx,
      )
    ).rows;
    locked();
    await released;
    await tx
      .updateTable("MediaDerivative")
      .set({ generationJobId: newer.id, updatedAt: old })
      .where("id", "=", derivative.id)
      .returning("id")
      .executeTakeFirstOrThrow();
  });
  await held;
  const recovery = recoverOrphanedDerivativeGenerations();
  const running = recovery.then(() => undefined);
  try {
    await vi.waitFor(
      async () => {
        const [activity] = (
          await sql<{ waiting: boolean }>`
        SELECT EXISTS (
          SELECT 1 FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event_type = 'Lock'
            AND query LIKE '%WITH orphan AS MATERIALIZED%'
        ) AS waiting
      `.execute(db)
        ).rows;
        expect(activity.waiting).toBe(true);
      },
      { timeout: 2000, interval: 20 },
    );
  } finally {
    unlock();
  }
  await writer;
  await running;
  expect(await read()).toMatchObject({
    status: "processing",
    generationJobId: newer.id,
  });
});
