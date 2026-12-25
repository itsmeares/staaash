import { randomUUID } from "node:crypto";

import {
  getAdminStorageUsageSummary,
  listAdminBackgroundJobs,
} from "@staaash/db/admin";
import { expect, it } from "vite-plus/test";

import {
  createFolder,
  createOwner,
  createStoredFile,
  insert,
  sql,
} from "@/server/plain-sql.test-helper";

it("adds up what each person stores", async () => {
  const empty = await createOwner();
  const person = await createOwner();
  const folder = await createFolder(person, person.rootId, "Photos");
  const replaced = await createStoredFile(person, folder.id, "a.txt", {
    sizeBytes: 12n,
  });
  await insert("FileVersion", {
    fileId: replaced.id,
    ownerUserId: person.id,
    storageKey: `versions/${person.id}/old.txt`,
    savedAt: new Date(),
    mimeType: "text/plain",
    sizeBytes: 100n,
    contentChecksum: "a".repeat(64),
  });
  await createStoredFile(person, person.rootId, "b.txt", {
    // More than a 32-bit number holds.
    sizeBytes: 5_000_000_000n,
  });

  const summary = await getAdminStorageUsageSummary();
  const rowOf = (id: string) => summary.rows.find((row) => row.userId === id);
  expect(rowOf(empty.id)).toMatchObject({
    retainedFileCount: 0,
    retainedFolderCount: 0,
    retainedBytes: 0n,
    lastContentActivityAt: null,
  });
  expect(rowOf(person.id)).toMatchObject({
    retainedFileCount: 2,
    retainedFolderCount: 1,
    retainedBytes: 5_000_000_112n,
    lastContentActivityAt: expect.any(Date),
  });
  expect(summary.totalUsers).toBe(summary.rows.length);
  expect(summary.retainedBytes).toBe(
    summary.rows.reduce((sum, row) => sum + row.retainedBytes, 0n),
  );
});

it("lists the newest runs of one kind", async () => {
  await sql(`DELETE FROM "BackgroundJob"`);
  const kind = `test.${randomUUID()}`;
  const updatedAt = (minute: number) =>
    new Date(Date.UTC(2026, 3, 6, 10, minute));
  // Two share a time, so the id has to decide.
  const jobs = await Promise.all(
    (
      [
        ["failed", 5],
        ["queued", 4],
        ["running", 4],
        ["queued", 1],
      ] as const
    ).map(([status, minute]) =>
      insert("BackgroundJob", {
        kind,
        status,
        payloadJson: {},
        runAt: updatedAt(0),
        updatedAt: updatedAt(minute),
      }),
    ),
  );
  await insert("BackgroundJob", {
    kind: "test.another",
    status: "succeeded",
    payloadJson: {},
    runAt: updatedAt(0),
  });
  const [failed, queued, running, oldest] = jobs.map((job) => job.id);
  const tied = [queued!, running!].sort().reverse();

  const list = async (options: {
    limit: number;
    statuses?: ("failed" | "queued" | "running")[];
  }) =>
    (await listAdminBackgroundJobs({ kind, ...options })).map((job) => job.id);
  expect(await list({ limit: 3 })).toEqual([failed, ...tied]);
  expect(await list({ limit: 10 })).toEqual([failed, ...tied, oldest]);
  expect(await list({ limit: 10, statuses: ["queued", "running"] })).toEqual([
    ...tied,
    oldest,
  ]);
});
