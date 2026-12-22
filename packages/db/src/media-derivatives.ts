import { type Database, getDb, type Selectable, sql } from "./client";

export { canHaveThumbnail } from "@staaash/config/media-types";
import {
  MEDIA_DERIVATIVE_GENERATE_JOB_KIND,
  ensureBackgroundJobScheduled,
} from "./jobs";

/**
 * The derivatives with a stored file among these files. One array value
 * keeps a folder of any size below PostgreSQL's bind-parameter limit.
 */
export const findStoredMediaDerivatives = (fileIds: string[]) =>
  sql<{
    id: string;
    storageKey: string;
    sizeBytes: bigint | null;
    storageRevision: number;
  }>`
    SELECT id, "storageKey", "sizeBytes", "storageRevision"
    FROM "MediaDerivative"
    WHERE "fileId" = ANY(${fileIds}::text[]) AND "storageKey" IS NOT NULL
  `
    .execute(getDb())
    .then((result) => result.rows);

export const DERIVATIVE_KIND_PREVIEW = "preview" as const;
export const DERIVATIVE_KIND_THUMBNAIL = "thumbnail" as const;
/** The full-size JPEG the viewer shows for a photo the browser cannot draw. */
export const DERIVATIVE_KIND_PHOTO = "photo" as const;
export const DERIVATIVE_PROFILE_1080P = "preview-1080p" as const;
export const DERIVATIVE_PROFILE_THUMB = "thumb-480" as const;
export const DERIVATIVE_PROFILE_PHOTO = "photo-jpeg" as const;

export const DERIVATIVE_STATUS_QUEUED = "queued" as const;
export const DERIVATIVE_STATUS_PROCESSING = "processing" as const;
export const DERIVATIVE_STATUS_READY = "ready" as const;
export const DERIVATIVE_STATUS_FAILED = "failed" as const;
export const DERIVATIVE_STATUS_STALE = "stale" as const;

export type DerivativeKind =
  | typeof DERIVATIVE_KIND_PREVIEW
  | typeof DERIVATIVE_KIND_THUMBNAIL
  | typeof DERIVATIVE_KIND_PHOTO;
export type DerivativeProfile =
  | typeof DERIVATIVE_PROFILE_1080P
  | typeof DERIVATIVE_PROFILE_THUMB
  | typeof DERIVATIVE_PROFILE_PHOTO;

/** The one profile each kind is made in. */
export const DERIVATIVE_PROFILE_OF = {
  [DERIVATIVE_KIND_PREVIEW]: DERIVATIVE_PROFILE_1080P,
  [DERIVATIVE_KIND_THUMBNAIL]: DERIVATIVE_PROFILE_THUMB,
  [DERIVATIVE_KIND_PHOTO]: DERIVATIVE_PROFILE_PHOTO,
} as const;

export type DerivativeStatus =
  | typeof DERIVATIVE_STATUS_QUEUED
  | typeof DERIVATIVE_STATUS_PROCESSING
  | typeof DERIVATIVE_STATUS_READY
  | typeof DERIVATIVE_STATUS_FAILED
  | typeof DERIVATIVE_STATUS_STALE;

/**
 * Thumbnails are small stills on their own switch, and smaller video copies
 * (`preview`) follow the heavier video switch. Photo previews have no switch:
 * without one a RAW, HEIC or TIFF photo cannot be opened at all.
 */
export const isDerivativeKindEnabled = (
  settings: { mediaThumbnailsEnabled: boolean; mediaPreviewEnabled: boolean },
  kind: DerivativeKind,
) =>
  kind === DERIVATIVE_KIND_PHOTO ||
  (kind === DERIVATIVE_KIND_PREVIEW
    ? settings.mediaPreviewEnabled
    : settings.mediaThumbnailsEnabled);

export type DerivativeGenerateReason =
  | "share-created"
  | "upload"
  | "first-view"
  | "manual-regenerate"
  // The viewer's browser loaded the video with no picture or not at all.
  | "unplayable";

export type MediaDerivativeRecord = Selectable<Database["MediaDerivative"]>;

const MAX_STORED_ERROR_LENGTH = 2000;

export const truncateDerivativeError = (err: string): string =>
  err.length > MAX_STORED_ERROR_LENGTH
    ? err.slice(0, MAX_STORED_ERROR_LENGTH) + "…"
    : err;

export const buildDerivativeStorageKey = (
  ownerUserId: string,
  fileId: string,
  profile: DerivativeProfile,
): string => {
  const fileName =
    profile === DERIVATIVE_PROFILE_THUMB
      ? "thumb-480.jpg"
      : profile === DERIVATIVE_PROFILE_PHOTO
        ? "photo.jpg"
        : `${profile}.mp4`;
  return `derivatives/${ownerUserId}/${fileId}/${fileName}`;
};

export const buildDerivativeDedupeKey = (
  fileId: string,
  kind: DerivativeKind,
  profile: DerivativeProfile,
) => `${MEDIA_DERIVATIVE_GENERATE_JOB_KIND}:${fileId}:${kind}:${profile}`;

export const scheduleDerivativeGenerate = async ({
  fileId,
  kind = DERIVATIVE_KIND_PREVIEW,
  profile = DERIVATIVE_PROFILE_1080P,
  reason,
  now = new Date(),
}: {
  fileId: string;
  kind?: DerivativeKind;
  profile?: DerivativeProfile;
  reason: DerivativeGenerateReason;
  now?: Date;
}) => {
  return ensureBackgroundJobScheduled({
    kind: MEDIA_DERIVATIVE_GENERATE_JOB_KIND,
    runAt: now,
    payloadJson: { fileId, kind, profile, reason },
    dedupeKey: buildDerivativeDedupeKey(fileId, kind, profile),
    now,
  });
};

export const findReadyDerivative = async (
  fileId: string,
  kind: DerivativeKind = DERIVATIVE_KIND_PREVIEW,
  profile: DerivativeProfile = DERIVATIVE_PROFILE_1080P,
): Promise<MediaDerivativeRecord | null> =>
  findDerivative(fileId, kind, profile, DERIVATIVE_STATUS_READY);

export const findDerivative = async (
  fileId: string,
  kind: DerivativeKind = DERIVATIVE_KIND_PREVIEW,
  profile: DerivativeProfile = DERIVATIVE_PROFILE_1080P,
  status?: string,
): Promise<MediaDerivativeRecord | null> => {
  let found = getDb()
    .selectFrom("MediaDerivative")
    .selectAll()
    .where("fileId", "=", fileId)
    .where("kind", "=", kind)
    .where("profile", "=", profile);
  if (status) found = found.where("status", "=", status);
  return (await found.executeTakeFirst()) ?? null;
};

export const upsertDerivativeQueued = async (
  fileId: string,
  kind: DerivativeKind,
  profile: DerivativeProfile,
  generationJobId: string | null = null,
): Promise<MediaDerivativeRecord> => {
  return getDb()
    .insertInto("MediaDerivative")
    .values({
      fileId,
      kind,
      profile,
      status: DERIVATIVE_STATUS_QUEUED,
      generationJobId,
    })
    .onConflict((conflict) =>
      conflict.columns(["fileId", "kind", "profile"]).doUpdateSet({
        status: DERIVATIVE_STATUS_QUEUED,
        error: null,
        storageKey: null,
        generatedAt: null,
        generationJobId,
      }),
    )
    .returningAll()
    .executeTakeFirstOrThrow();
};

/**
 * Ends an unfinished generation attempt as stale or failed. Only the job that
 * owns the derivative can do this, so a late write from an old attempt cannot
 * overwrite a newer one.
 */
export const settleDerivativeIfOwned = async (
  id: string,
  generationJobId: string,
  outcome:
    | { status: typeof DERIVATIVE_STATUS_STALE }
    | { status: typeof DERIVATIVE_STATUS_FAILED; error: string },
): Promise<boolean> => {
  const { numUpdatedRows } = await getDb()
    .updateTable("MediaDerivative")
    .set(
      outcome.status === DERIVATIVE_STATUS_STALE
        ? { status: DERIVATIVE_STATUS_STALE, storageKey: null, sizeBytes: null }
        : {
            status: DERIVATIVE_STATUS_FAILED,
            error: truncateDerivativeError(outcome.error),
          },
    )
    .where("id", "=", id)
    .where("generationJobId", "=", generationJobId)
    .where("status", "in", [
      DERIVATIVE_STATUS_QUEUED,
      DERIVATIVE_STATUS_PROCESSING,
    ])
    .executeTakeFirst();
  return numUpdatedRows > 0n;
};

export const touchDerivativeViewed = async (
  id: string,
  now: Date,
): Promise<void> => {
  await getDb()
    .updateTable("MediaDerivative")
    .set({ lastViewedAt: now })
    .where("id", "=", id)
    .returning("id")
    .executeTakeFirstOrThrow();
};

export const touchDerivativeShared = async (
  fileId: string,
  kind: DerivativeKind,
  profile: DerivativeProfile,
  now: Date,
): Promise<void> => {
  await getDb()
    .updateTable("MediaDerivative")
    .set({ lastSharedAt: now })
    .where("fileId", "=", fileId)
    .where("kind", "=", kind)
    .where("profile", "=", profile)
    .execute();
};
