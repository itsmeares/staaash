import { getPrisma } from "@staaash/db/client";
import {
  buildFileVersionPurge,
  DEFAULT_FILE_VERSION_RETENTION_DAYS,
  MAX_FILE_VERSIONS_PER_FILE,
} from "@staaash/db/file-versions";
import type { BackgroundJobRecord } from "@staaash/db/jobs";

import { runWorkerStorageMutation } from "../durable-storage-mutation.js";
import type { JobContext } from "../job-context.js";
import type { WorkerStoragePaths } from "../storage-maintenance.js";

const DAY_MS = 24 * 60 * 60 * 1000;
// One journal entry per page keeps its preparation inside the storage
// transaction limit.
const PAGE_SIZE = 500;
const ACTIVE_MUTATION_STATUSES = [
  "preparing",
  "prepared",
  "running",
  "retrying",
  "metadata_committed",
  "finalizing",
  "recovery_required",
];

/** Versions another change holds wait for a later run. */
const withoutBusyVersions = async <T extends { id: string }>(versions: T[]) => {
  const busy = await getPrisma().storageMutationEntity.findMany({
    where: {
      entityType: "version",
      entityId: { in: versions.map((version) => version.id) },
      mutation: { status: { in: ACTIVE_MUTATION_STATUSES } },
    },
    select: { entityId: true },
  });
  const busyIds = new Set(busy.map((row) => row.entityId));
  return versions.filter((version) => !busyIds.has(version.id));
};

/** Versions past the newest MAX_FILE_VERSIONS_PER_FILE of their file; ranked once per run. */
const findVersionsOverCap = async () =>
  (
    await getPrisma().$queryRaw<Array<{ id: string }>>`
      SELECT id FROM (
        SELECT id, row_number() OVER (
          PARTITION BY "fileId" ORDER BY "createdAt" DESC, id DESC
        ) AS newest
        FROM "FileVersion"
        WHERE NOT "keptUntilDeleted" AND "fileId" IN (
          SELECT "fileId" FROM "FileVersion"
          WHERE NOT "keptUntilDeleted"
          GROUP BY "fileId"
          HAVING count(*) > ${MAX_FILE_VERSIONS_PER_FILE}
        )
      ) ranked
      WHERE newest > ${MAX_FILE_VERSIONS_PER_FILE}`
  ).map((row) => row.id);

/**
 * Of the run's over-cap ids, those still past their file's newest
 * MAX_FILE_VERSIONS_PER_FILE now, so a version deleted since the run began
 * never lets the cap take one more.
 */
const stillOverCap = async (ids: string[]) =>
  new Set(
    (
      await getPrisma().$queryRaw<Array<{ id: string }>>`
        SELECT id FROM (
          SELECT id, row_number() OVER (
            PARTITION BY "fileId" ORDER BY "createdAt" DESC, id DESC
          ) AS newest
          FROM "FileVersion"
          WHERE NOT "keptUntilDeleted" AND "fileId" IN (
            SELECT "fileId" FROM "FileVersion" WHERE id = ANY(${ids}::text[])
          )
        ) ranked
        WHERE newest > ${MAX_FILE_VERSIONS_PER_FILE} AND id = ANY(${ids}::text[])`
    ).map((row) => row.id),
  );

/** Ids past the retention days or over the cap, after the given id. */
const findExpiredVersionIds = async (
  cutoff: Date,
  overCap: string[],
  after: string,
) =>
  // One array parameter, so a long over-cap list never hits the bind limit.
  (
    await getPrisma().$queryRaw<Array<{ id: string }>>`
      SELECT id FROM "FileVersion"
      WHERE ("createdAt" <= ${cutoff} OR id = ANY(${overCap}::text[]))
        AND NOT "keptUntilDeleted"
        AND id > ${after}
      ORDER BY id
      LIMIT ${PAGE_SIZE}`
  ).map((row) => row.id);

/**
 * Deletes older versions that newer content replaced more than the admin's
 * retention days before this run, and the oldest past the per-file cap, one
 * journal entry per owner and page. A kept original is never due.
 */
export const handleFileVersionRetention = async (
  job: BackgroundJobRecord,
  storagePaths: WorkerStoragePaths,
  { signal }: Pick<JobContext, "signal">,
) => {
  const prisma = getPrisma();
  const settings = await prisma.systemSettings.findUnique({
    where: { id: "singleton" },
    select: { fileVersionRetentionDays: true },
  });
  const days =
    settings?.fileVersionRetentionDays ?? DEFAULT_FILE_VERSION_RETENTION_DAYS;
  const cutoff = new Date(job.createdAt.getTime() - days * DAY_MS);
  const overCap = await findVersionsOverCap();
  let after = "";
  let deleted = 0;
  for (;;) {
    // Each owner's purge commits on its own, so stopping between them is safe.
    signal.throwIfAborted();
    const ids = await findExpiredVersionIds(cutoff, overCap, after);
    if (ids.length === 0) return { deleted };
    after = ids.at(-1)!;
    const page = await prisma.fileVersion.findMany({
      where: { id: { in: ids } },
      orderBy: { id: "asc" },
      select: {
        id: true,
        createdAt: true,
        fileId: true,
        ownerUserId: true,
        storageKey: true,
        sizeBytes: true,
        contentChecksum: true,
        storageRevision: true,
      },
    });
    const overCapNow = await stillOverCap(
      page
        .filter((version) => version.createdAt > cutoff)
        .map((version) => version.id),
    );
    const due = page.filter(
      (version) => version.createdAt <= cutoff || overCapNow.has(version.id),
    );
    const byOwner = new Map<string, typeof page>();
    for (const version of await withoutBusyVersions(due)) {
      byOwner.set(version.ownerUserId, [
        ...(byOwner.get(version.ownerUserId) ?? []),
        version,
      ]);
    }
    for (const [ownerUserId, versions] of byOwner) {
      signal.throwIfAborted();
      const purge = buildFileVersionPurge(versions);
      await runWorkerStorageMutation({
        kind: "version_purge",
        ownerUserId,
        storagePaths,
        signal,
        metadataOperations: purge.operations,
        steps: purge.steps,
        entities: purge.entities,
      });
      deleted += versions.length;
    }
  }
};
