import { randomUUID } from "node:crypto";
import { expect, it } from "vite-plus/test";
import { getDb, toJson } from "@staaash/db/client";
import { dismissBackgroundJob, retryBackgroundJob } from "@staaash/db/jobs";
import { countRows } from "../count-rows.test-helper";

it("dismisses once under concurrent requests and preserves the job in history", async () => {
  const db = getDb();
  const id = randomUUID();
  await db
    .insertInto("BackgroundJob")
    .values({
      id,
      kind: "media.derivative.generate",
      status: "dead",
      payloadJson: toJson({}),
      lastError: "Original failure",
    })
    .execute();
  const results = await Promise.all(
    Array.from({ length: 4 }, () =>
      dismissBackgroundJob({ jobId: id, actorUserId: "test-owner" }),
    ),
  );
  expect(results.filter((result) => result.actionApplied)).toHaveLength(1);
  expect(
    await db
      .selectFrom("BackgroundJob")
      .selectAll()
      .where("id", "=", id)
      .executeTakeFirst(),
  ).toMatchObject({
    status: "cancelled",
    lastError: "Original failure",
  });
  expect(
    await countRows(
      db
        .selectFrom("BackgroundJobEvent")
        .where("jobId", "=", id)
        .where("type", "=", "dismissed"),
    ),
  ).toBe(1);
  expect(
    await retryBackgroundJob({
      jobId: id,
      actorUserId: "test-owner",
      failedOnly: true,
    }),
  ).toMatchObject({ status: "cancelled", actionApplied: false });
  expect(
    await retryBackgroundJob({ jobId: id, actorUserId: "test-owner" }),
  ).toMatchObject({ status: "queued", actionApplied: true });
  expect(
    await dismissBackgroundJob({ jobId: id, actorUserId: "test-owner" }),
  ).toMatchObject({ status: "queued", actionApplied: false });
});
