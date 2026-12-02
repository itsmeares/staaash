import { describe, expect, it } from "vite-plus/test";

import { buildRestoreReconciliationHealthSummary } from "@/server/restore";

describe("restore reconciliation", () => {
  it("does not warn when the restore check never ran", () => {
    expect(buildRestoreReconciliationHealthSummary(null)).toMatchObject({
      status: "healthy",
      runStatus: null,
    });
  });

  it("marks clean completed runs as healthy and failed runs as errors", () => {
    expect(
      buildRestoreReconciliationHealthSummary({
        id: "run-1",
        status: "succeeded",
        triggeredByUserId: "owner-1",
        backgroundJobId: "job-1",
        startedAt: new Date("2026-04-09T10:00:00.000Z"),
        completedAt: new Date("2026-04-09T10:01:00.000Z"),
        missingOriginalCount: 0,
        orphanedStorageCount: 0,
        details: {
          missingOriginals: [],
          orphanedStorageKeys: [],
        },
        lastError: null,
        createdAt: new Date("2026-04-09T10:00:00.000Z"),
        updatedAt: new Date("2026-04-09T10:01:00.000Z"),
      }).status,
    ).toBe("healthy");

    expect(
      buildRestoreReconciliationHealthSummary({
        id: "run-2",
        status: "failed",
        triggeredByUserId: "owner-1",
        backgroundJobId: "job-2",
        startedAt: null,
        completedAt: new Date("2026-04-09T11:00:00.000Z"),
        missingOriginalCount: 0,
        orphanedStorageCount: 0,
        details: {
          missingOriginals: [],
          orphanedStorageKeys: [],
        },
        lastError: "scan failed",
        createdAt: new Date("2026-04-09T11:00:00.000Z"),
        updatedAt: new Date("2026-04-09T11:00:00.000Z"),
      }).status,
    ).toBe("error");
  });

  it("names damaged older versions apart from missing originals", () => {
    expect(
      buildRestoreReconciliationHealthSummary({
        id: "run-3",
        status: "succeeded",
        triggeredByUserId: "owner-1",
        backgroundJobId: "job-3",
        startedAt: new Date("2026-04-09T12:00:00.000Z"),
        completedAt: new Date("2026-04-09T12:01:00.000Z"),
        missingOriginalCount: 0,
        orphanedStorageCount: 0,
        details: {
          missingOriginals: [],
          orphanedStorageKeys: [],
          damagedVersions: [
            { fileId: "file-1", versionId: "version-1", storageKey: "v" },
          ],
        },
        lastError: null,
        createdAt: new Date("2026-04-09T12:00:00.000Z"),
        updatedAt: new Date("2026-04-09T12:01:00.000Z"),
      }),
    ).toMatchObject({
      status: "warning",
      missingOriginalCount: 0,
      message:
        "Latest restore check found 0 missing originals and 0 orphaned storage files. 1 older versions are missing or changed.",
    });
  });
});
