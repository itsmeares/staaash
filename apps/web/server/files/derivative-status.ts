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
  const jobWhere = {
    kind: MEDIA_DERIVATIVE_GENERATE_JOB_KIND,
    dedupeKey: buildDerivativeDedupeKey(fileId, kind, profile),
  };
  const newestFirst = [{ createdAt: "desc" as const }, { id: "desc" as const }];
  // A retry reuses an older row, so an active run is looked up on its own.
  const [active, latest, derivative] = await db.$transaction(
    [
      db.backgroundJob.findFirst({
        where: { ...jobWhere, status: { in: ["queued", "running"] } },
        orderBy: newestFirst,
        select: { id: true, status: true },
      }),
      db.backgroundJob.findFirst({
        where: jobWhere,
        orderBy: newestFirst,
        select: { id: true, status: true },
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
  const status = resolveStatus(active ?? latest, preview);
  return {
    status,
    generatedAt:
      status === "ready" ? (preview.generatedAt?.toISOString() ?? null) : null,
  };
}

type PreviewRecord = { status: string; generationJobId: string | null };
const isUnfinished = (preview: PreviewRecord) =>
  ["queued", "processing"].includes(preview.status);
function runningStatus(jobId: string, preview: PreviewRecord) {
  if (preview.generationJobId !== jobId) return "processing";
  // Publication can finish before the worker completes the job bookkeeping.
  return preview.status === "ready" ? "ready" : "processing";
}
function resolveStatus(
  job: { id: string; status: string } | null,
  preview: PreviewRecord,
) {
  if (job?.status === "running") return runningStatus(job.id, preview);
  if (job?.status === "queued") return "queued";
  // A finished run never outranks a published preview: an attempt resets the
  // preview before it can fail it, and old runs get pruned.
  if (
    job &&
    preview.status !== "ready" &&
    ["failed", "dead"].includes(job.status)
  ) {
    return "failed";
  }
  return isUnfinished(preview) ? "stale" : preview.status;
}
