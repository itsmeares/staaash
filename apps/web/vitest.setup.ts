import path from "node:path";
import { vi } from "vite-plus/test";

// Files in one worker run one after another, so one storage root per worker
// keeps parallel test files from deleting each other's fixtures.
process.env.UPLOAD_LOCATION = path.resolve(
  __dirname,
  ".tmp",
  "vitest-files",
  process.env.VITEST_POOL_ID ?? "0",
);

const defaultSystemSettings = {
  id: "singleton",
  sessionMaxAgeDays: 30,
  maxUploadBytes: BigInt(10737418240),
  uploadTimeoutMinutes: 60,
  uploadStagingRetentionHours: 2,
  resumableMaxReservedBytesPerUser: BigInt(21474836480),
  resumableMaxReservedBytesInstance: BigInt(107374182400),
  workerHeartbeatMaxAgeSeconds: 120,
  updateCheckEnabled: true,
  updateChannel: null,
  updateCheckRepository: "itsmeares/staaash",
  timeZone: "UTC",
  maintenanceRunTime: "02:00",
  mediaThumbnailsEnabled: true,
  mediaPreviewEnabled: true,
  mediaPreviewGenerateOnUpload: false,
  mediaPreviewGenerateOnFirstView: true,
  mediaPreviewGenerateOnShare: true,
  mediaPreviewThresholdBytes: BigInt(367001600),
  mediaPreviewRetentionDays: 14,
  mediaPreviewMaxHeight: 1080,
  zipArchiveRetentionDays: 7,
  fileVersionRetentionDays: 30,
  mediaPreviewCrf: 22,
  createdAt: new Date("2026-01-01T00:00:00.000Z"),
  updatedAt: new Date("2026-01-01T00:00:00.000Z"),
};

vi.mock("@staaash/db/client", async (importOriginal) => {
  const original = await importOriginal<typeof import("@staaash/db/client")>();
  const { fakePool } = await import("./server/fake-pool.test-helper");
  const db = original.createDb(
    fakePool({ SystemSettings: () => defaultSystemSettings }),
  );
  return {
    ...original,
    getDb: () => db,
    getStorageDb: () => db,
    getPrisma: () => ({
      systemSettings: {
        findUnique: vi.fn().mockResolvedValue(defaultSystemSettings),
        create: vi.fn().mockResolvedValue(defaultSystemSettings),
      },
      instance: {
        findUnique: vi.fn().mockResolvedValue(null),
        update: vi.fn().mockResolvedValue(null),
      },
    }),
  };
});
