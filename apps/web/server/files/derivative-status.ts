import { getPrisma, Prisma } from "@staaash/db/client";
import { MEDIA_DERIVATIVE_GENERATE_JOB_KIND } from "@staaash/db/jobs";
import {
  buildDerivativeDedupeKey,
  DERIVATIVE_KIND_PREVIEW,
  DERIVATIVE_PROFILE_OF,
  type DerivativeKind,
} from "@staaash/db/media-derivatives";

/** The caller must authorize access to the private file before reading its job state. */
export async function getPrivatePreviewStatus(
  fileId: string,
  kind: DerivativeKind = DERIVATIVE_KIND_PREVIEW,
) {
  const profile = DERIVATIVE_PROFILE_OF[kind];
  const db = getPrisma();
  // Read one snapshot: a job can finish between the two status queries.
  const [job, derivative] = await db.$transaction(
    [
      db.backgroundJob.findFirst({
        where: {
          kind: MEDIA_DERIVATIVE_GENERATE_JOB_KIND,
          dedupeKey: buildDerivativeDedupeKey(fileId, kind, profile),
        },
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        select: { id: true, status: true, createdAt: true },
      }),
      db.mediaDerivative.findUnique({
        where: {
          fileId_kind_profile: {
            fileId,
            kind,
            profile,
          },
        },
        select: { status: true, generatedAt: true, generationJobId: true },
      }),
    ],
    { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
  );

  const preview = derivative ?? {
    status: "none",
    generatedAt: null,
    generationJobId: null,
  };
  const status = resolveStatus(job, preview);
  return {
    status,
    generatedAt:
      status === "ready" ? (preview.generatedAt?.toISOString() ?? null) : null,
  };
}

type PreviewRecord = {
  status: string;
  generatedAt: Date | null;
  generationJobId: string | null;
};
const isUnfinished = (preview: PreviewRecord) =>
  ["queued", "processing"].includes(preview.status);
function runningStatus(jobId: string, preview: PreviewRecord) {
  if (preview.generationJobId !== jobId) return "processing";
  // Publication can finish before the worker completes the job bookkeeping.
  return preview.status === "ready" ? "ready" : "processing";
}
function resolveStatus(
  latest: { id: string; status: string; createdAt: Date } | null,
  preview: PreviewRecord,
) {
  // A run from before the published preview is history; it must not mark a
  // working preview failed once the newer successful run is pruned.
  const job =
    latest && preview.generatedAt && latest.createdAt < preview.generatedAt
      ? null
      : latest;
  if (job?.status === "running") return runningStatus(job.id, preview);
  // Old finished runs get pruned, so a missing job means none is running.
  if (!job || job.status === "cancelled" || job.status === "succeeded") {
    return isUnfinished(preview) ? "stale" : preview.status;
  }
  const states: Record<string, string> = {
    queued: "queued",
    failed: "failed",
    dead: "failed",
  };
  return states[job.status] ?? preview.status;
}
