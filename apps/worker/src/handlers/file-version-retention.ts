import { getPrisma } from "@staaash/db/client";
import {
  buildFileVersionPurge,
  DEFAULT_FILE_VERSION_RETENTION_DAYS,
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

/**
 * Deletes older versions that newer content replaced more than the admin's
 * retention days before this run, oldest pages first, one journal entry per
 * owner and page.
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
  let after = "";
  let deleted = 0;
  for (;;) {
    // Each owner's purge commits on its own, so stopping between them is safe.
    signal.throwIfAborted();
    const page = await prisma.fileVersion.findMany({
      where: { createdAt: { lte: cutoff }, id: { gt: after } },
      orderBy: { id: "asc" },
      take: PAGE_SIZE,
      select: {
        id: true,
        fileId: true,
        ownerUserId: true,
        storageKey: true,
        sizeBytes: true,
        contentChecksum: true,
        storageRevision: true,
      },
    });
    if (page.length === 0) return { deleted };
    after = page.at(-1)!.id;
    const byOwner = new Map<string, typeof page>();
    for (const version of await withoutBusyVersions(page)) {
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
