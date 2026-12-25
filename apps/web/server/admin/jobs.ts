import { listAdminBackgroundJobs } from "@staaash/db/admin";
import { getDb } from "@staaash/db/client";
import {
  ALL_SUPPORTED_JOB_KINDS,
  MEDIA_DERIVATIVE_GENERATE_JOB_KIND,
  ZIP_ARCHIVE_GENERATE_JOB_KIND,
  ensureBackgroundJobScheduled,
  getQueueOperationalSummary,
  listBackgroundJobEvents,
  type BackgroundJobRecord,
  type SupportedBackgroundJobKind,
} from "@staaash/db/jobs";

// A zip belongs to one download, and the person downloading sees how it went.
export const ADMIN_JOB_KINDS = ALL_SUPPORTED_JOB_KINDS.filter(
  (kind) => kind !== ZIP_ARCHIVE_GENERATE_JOB_KIND,
);

export const getAdminJobStateSnapshot = async () => {
  const [lastRuns, summary, problems] = await Promise.all([
    getLastRunPerKind(),
    getQueueOperationalSummary(),
    getAdminProblemJobs(),
  ]);

  const entries = Object.entries(lastRuns);
  const named = await addPreviewOwners(
    entries.flatMap(([, job]) => (job ? [job] : [])),
  );
  const byId = new Map(named.map((job) => [job.id, job]));
  return {
    lastRuns: Object.fromEntries(
      entries.map(([kind, job]) => [kind, job ? byId.get(job.id)! : null]),
    ),
    summary,
    problems,
  };
};

/**
 * Each kind's latest failed runs. One shared limit would let a burst of one
 * kind hide another's failure, and zips are left out like everywhere else.
 */
const getAdminProblemJobs = async () => {
  const perKind = await Promise.all(
    ADMIN_JOB_KINDS.map((kind) =>
      listAdminBackgroundJobs({
        kind,
        statuses: ["failed", "dead"],
        limit: 20,
      }),
    ),
  );
  return addPreviewOwners(
    perKind
      .flat()
      .sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime()),
  );
};

export const getAdminJobEvents = async (jobId: string) => {
  const [events, job] = await Promise.all([
    listBackgroundJobEvents({ jobId }),
    getDb()
      .selectFrom("BackgroundJob")
      .select("kind")
      .where("id", "=", jobId)
      .executeTakeFirst(),
  ]);
  if (!job || !isPreviewJob(job)) return events;
  return events.map((event) =>
    ADMIN_EVENT_TYPES.has(event.type)
      ? event
      : { ...event, message: previewReason(event.message) },
  );
};

/** Queues a job now, unless one of its kind already waits or runs. */
export const enqueueAdminJob = (kind: SupportedBackgroundJobKind) => {
  const now = new Date();
  return ensureBackgroundJobScheduled({
    kind,
    runAt: now,
    payloadJson: { source: "admin-manual-trigger" },
    windowEnd: now,
    now,
  });
};

const isWaiting = (job: BackgroundJobRecord) => job.status === "queued";

const selectRepresentativeAdminJob = (jobs: BackgroundJobRecord[], now: Date) =>
  jobs.find((job) => job.status === "running") ??
  jobs.find((job) => isWaiting(job) && job.runAt <= now) ??
  // A dismissed or cancelled run says less than the last real one.
  jobs.find((job) => !isWaiting(job) && job.status !== "cancelled") ??
  jobs.find((job) => !isWaiting(job)) ??
  jobs[0] ??
  null;

const getLastRunPerKind = async () => {
  const now = new Date();
  const results = await Promise.all(
    ADMIN_JOB_KINDS.map(async (kind) => {
      const jobs = await listAdminBackgroundJobs({ kind, limit: 100 });
      return { kind, job: selectRepresentativeAdminJob(jobs, now) };
    }),
  );
  return Object.fromEntries(
    results.map(({ kind, job }) => [kind, job]),
  ) as Record<string, (typeof results)[number]["job"]>;
};

/** One kind's latest runs, with the owner's name on each preview job. */
export const getAdminJobRuns = async (kind: string) => ({
  items: await addPreviewOwners(
    await listAdminBackgroundJobs({ kind, limit: 100 }),
  ),
});

const STORAGE_BUSY_ERRORS = new Set([
  "Another durable storage mutation owns this resource.",
  "The durable storage mutation is being recovered.",
  "The durable storage mutation requires operator recovery.",
  "Storage is busy. Try again shortly.",
  "Source file has an unfinished storage mutation.",
]);

// Preview jobs point at a member's file. Admins see whose drive it is and a
// plain reason, never the file name or the raw error, which holds its path.
const previewReason = (error: string | null) => {
  if (!error) return null;
  if (error === "Cancelled by admin.") return error;
  // Whole messages only: a path inside a raw error can hold the same words.
  if (STORAGE_BUSY_ERRORS.has(error))
    return "Storage is busy. Try again shortly.";
  if (/^File \S+ not found or deleted\.$/.test(error))
    return "The file was deleted.";
  if (/ffprobe|ffmpeg/.test(error)) return "Couldn't read this file.";
  return "Couldn't make a preview.";
};

// Events whose message Staaash writes itself, without any file detail.
const ADMIN_EVENT_TYPES = new Set([
  "queued",
  "claimed",
  "started",
  "succeeded",
  "cancelled",
  "cancel_ack",
  "retry_requested",
  "dismissed",
]);

const isPreviewJob = (job: { kind: string }) =>
  job.kind === MEDIA_DERIVATIVE_GENERATE_JOB_KIND;

const addPreviewOwners = async (items: BackgroundJobRecord[]) => {
  const fileIdOf = (job: (typeof items)[number]) =>
    isPreviewJob(job)
      ? (job.payloadJson as { fileId?: string } | null)?.fileId
      : undefined;
  const fileIds = items.map(fileIdOf).filter((id): id is string => Boolean(id));
  const files = fileIds.length
    ? await getDb()
        .selectFrom("File")
        .innerJoin("User", "User.id", "File.ownerUserId")
        .select(["File.id", "User.displayName", "User.email"])
        .where("File.id", "in", fileIds)
        .execute()
    : [];
  const owners = new Map(
    files.map((file) => [file.id, file.displayName ?? file.email]),
  );
  return items.map((job) => {
    if (!isPreviewJob(job)) return { ...job, ownerName: null };
    const fileId = fileIdOf(job);
    return {
      ...job,
      lastError: previewReason(job.lastError),
      ownerName: fileId ? (owners.get(fileId) ?? null) : null,
    };
  });
};

export const getAdminProblemJobIds = async (kind: string) => {
  const jobs = await getDb()
    .selectFrom("BackgroundJob")
    .select("id")
    .where("kind", "=", kind)
    .where("status", "in", ["failed", "dead"])
    .orderBy("id")
    .execute();
  return jobs.map((job) => job.id);
};
