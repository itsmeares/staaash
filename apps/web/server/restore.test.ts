import { describe, expect, it } from "vite-plus/test";

import { buildRestoreReconciliationHealthSummary } from "@/server/restore";

type Run = NonNullable<
  Parameters<typeof buildRestoreReconciliationHealthSummary>[0]
>;

/** The health of a check that found nothing, except for `values`. */
const summaryOf = (values: Partial<Run> = {}) => {
  const at = new Date("2026-04-09T10:00:00.000Z");
  return buildRestoreReconciliationHealthSummary({
    id: "run-1",
    status: "succeeded",
    triggeredByUserId: "owner-1",
    backgroundJobId: "job-1",
    startedAt: at,
    completedAt: at,
    missingOriginalCount: 0,
    orphanedStorageCount: 0,
    details: { missingOriginals: [], orphanedStorageKeys: [] },
    lastError: null,
    createdAt: at,
    updatedAt: at,
    ...values,
  });
};

describe("restore reconciliation", () => {
  it("does not warn when the restore check never ran", () => {
    expect(buildRestoreReconciliationHealthSummary(null)).toMatchObject({
      status: "healthy",
      runStatus: null,
    });
  });

  it("marks clean completed runs as healthy and failed runs as errors", () => {
    expect(summaryOf({}).status).toBe("healthy");

    expect(
      summaryOf({
        status: "failed",
        lastError: "scan failed",
      }).status,
    ).toBe("error");
  });

  it("names damaged older versions apart from missing originals", () => {
    expect(
      summaryOf({
        details: {
          missingOriginals: [],
          orphanedStorageKeys: [],
          damagedVersions: [
            { fileId: "file-1", versionId: "version-1", storageKey: "v" },
          ],
        },
      }),
    ).toMatchObject({
      status: "warning",
      missingOriginalCount: 0,
      message: "Latest restore check found 1 damaged older version.",
    });
  });
});
