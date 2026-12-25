import type { Db } from "@staaash/db/client";
import { buildDerivativeDedupeKey } from "@staaash/db/media-derivatives";

const ZIP_JOB_PREFIX = "zip.archive.generate:";

/** The previews and zips that a queued or running job is still making. */
export const findActiveGeneratedJobKeys = async (client: Db) =>
  new Set(
    (
      await client
        .selectFrom("BackgroundJob")
        .select("dedupeKey")
        .where("kind", "in", [
          "media.derivative.generate",
          "zip.archive.generate",
        ])
        .where("status", "in", ["queued", "running"])
        .execute()
    ).flatMap((job) => job.dedupeKey ?? []),
  );

/** Storage keys of the temp files those jobs write to. */
export const activeGeneratedTempKeys = (
  jobKeys: Set<string>,
  derivatives: Array<{
    id: string;
    fileId: string;
    kind: string;
    profile: string;
  }>,
) => [
  ...derivatives
    .filter((item) =>
      jobKeys.has(
        buildDerivativeDedupeKey(item.fileId, item.kind, item.profile),
      ),
    )
    .flatMap(({ id }) => [
      `tmp/derivatives/${id}.jpg.tmp`,
      `tmp/derivatives/${id}.mp4.tmp`,
    ]),
  ...[...jobKeys]
    .filter((key) => key.startsWith(ZIP_JOB_PREFIX))
    .map((key) => `tmp/archives/${key.slice(ZIP_JOB_PREFIX.length)}.zip.tmp`),
];
