import { getDb } from "@staaash/db/client";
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
  // Read one snapshot: a job can finish between the status queries.
  const [active, latest, derivative] = await getDb()
    .transaction()
    .setIsolationLevel("repeatable read")
    .execute(async (tx) => {
      const newest = tx
        .selectFrom("BackgroundJob")
        .select(["id", "status"])
        .where("kind", "=", MEDIA_DERIVATIVE_GENERATE_JOB_KIND)
        .where(
          "dedupeKey",
          "=",
          buildDerivativeDedupeKey(fileId, kind, profile),
        )
        .orderBy("createdAt", "desc")
        .orderBy("id", "desc")
        .limit(1);
      return [
        // A retry reuses an older row, so an active run is looked up on its own.
        await newest
          .where("status", "in", ["queued", "running"])
          .executeTakeFirst(),
        await newest.executeTakeFirst(),
        await tx
          .selectFrom("MediaDerivative")
          .select(["status", "generatedAt", "generationJobId"])
          .where("fileId", "=", fileId)
          .where("kind", "=", kind)
          .where("profile", "=", profile)
          .executeTakeFirst(),
      ] as const;
    });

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
  job: { id: string; status: string } | undefined,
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
