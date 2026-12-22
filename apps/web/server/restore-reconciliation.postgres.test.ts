import { expect, it } from "vite-plus/test";
import { getDb, toJson } from "@staaash/db/client";
import {
  completeRestoreReconciliationRun,
  ensureRestoreReconciliationRun,
  listRecentRestoreReconciliationRuns,
  markRestoreReconciliationRunRunning,
  readLatestRestoreReconciliationRun,
} from "@staaash/db/reconciliation";

import { insert, sql } from "./plain-sql.test-helper";
import { countRows } from "./count-rows.test-helper";

it("concurrent API and worker creation keeps one restore check without resetting progress", async () => {
  const db = getDb();
  const job = await db
    .insertInto("BackgroundJob")
    .values({
      kind: "restore.reconcile",
      payloadJson: toJson({}),
      runAt: new Date(),
    })
    .returningAll()
    .executeTakeFirstOrThrow();
  const runs = await Promise.all(
    Array.from({ length: 8 }, () =>
      ensureRestoreReconciliationRun({
        backgroundJobId: job.id,
        triggeredByUserId: null,
      }),
    ),
  );
  expect(new Set(runs.map((run) => run.id)).size).toBe(1);
  expect(
    await countRows(
      db
        .selectFrom("RestoreReconciliationRun")
        .where("backgroundJobId", "=", job.id),
    ),
  ).toBe(1);
  await markRestoreReconciliationRunRunning({ backgroundJobId: job.id });
  expect(
    await ensureRestoreReconciliationRun({
      backgroundJobId: job.id,
      triggeredByUserId: null,
    }),
  ).toMatchObject({ id: runs[0].id, status: "running" });
});

it("keeps what a check found and still reads an older version's notes", async () => {
  await sql(`DELETE FROM "RestoreReconciliationRun"`);
  const job = await insert("BackgroundJob", {
    kind: "restore.reconcile",
    payloadJson: {},
    runAt: new Date(),
  });
  const older = await insert("RestoreReconciliationRun", {
    status: "succeeded",
    detailsJson: { missingOriginals: ["not a file"], checksumMismatches: 3 },
    createdAt: new Date("2026-04-09T08:00:00.000Z"),
  });
  const { id } = await ensureRestoreReconciliationRun({
    backgroundJobId: job.id,
    triggeredByUserId: null,
  });
  const details = {
    missingOriginals: [{ fileId: "file-1", storageKey: "files/…/a.txt" }],
    orphanedStorageKeys: ["files/…/b.txt", "files/…/c.txt"],
    damagedVersions: [
      { fileId: "file-1", versionId: "version-1", storageKey: "versions/…/a" },
    ],
  };
  expect(
    await completeRestoreReconciliationRun({
      backgroundJobId: job.id,
      details,
    }),
  ).toMatchObject({
    id,
    status: "succeeded",
    missingOriginalCount: 1,
    orphanedStorageCount: 2,
    details,
  });
  expect(await readLatestRestoreReconciliationRun()).toMatchObject({ id });
  expect(await listRecentRestoreReconciliationRuns({ limit: 1 })).toHaveLength(
    1,
  );
  expect(await listRecentRestoreReconciliationRuns()).toMatchObject([
    { id },
    {
      id: older.id,
      details: { missingOriginals: [], orphanedStorageKeys: [] },
    },
  ]);
});
