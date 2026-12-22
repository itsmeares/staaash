import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({
  uploadAggregate: vi.fn(),
  mutationAggregate: vi.fn(),
  findUnique: vi.fn(),
}));

vi.mock("@staaash/db/client", async (importOriginal) => {
  const original = await importOriginal<typeof import("@staaash/db/client")>();
  const { fakePool } = await import("@/server/fake-pool.test-helper");
  const db = original.createDb(
    fakePool({
      User: mocks.findUnique,
      UploadSession: mocks.uploadAggregate,
      StorageMutation: mocks.mutationAggregate,
    }),
  );
  return { ...original, getDb: () => db };
});

import { FilesError } from "@/server/files/errors";
import {
  assertUserStorageQuotaAvailable,
  getUserStorageUsed,
} from "./user-storage";

describe("user storage usage", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.mutationAggregate.mockResolvedValue({ bytes: null });
  });

  it("returns a user's stored usage and preserves bigint precision", async () => {
    mocks.findUnique.mockResolvedValue({
      committedStorageBytes: 9_007_199_254_740_993n,
    });
    mocks.uploadAggregate.mockResolvedValue({ bytes: 7n });

    await expect(getUserStorageUsed("user-1")).resolves.toEqual({
      committedBytes: 9_007_199_254_740_993n,
      reservedBytes: 7n,
      usedBytes: 9_007_199_254_741_000n,
    });
  });

  it("counts in-flight direct upload reservations as reserved", async () => {
    mocks.findUnique.mockResolvedValue({ committedStorageBytes: 10n });
    mocks.uploadAggregate.mockResolvedValue({ bytes: 7n });
    mocks.mutationAggregate.mockResolvedValue({ bytes: 5n });

    await expect(getUserStorageUsed("user-1")).resolves.toEqual({
      committedBytes: 10n,
      reservedBytes: 12n,
      usedBytes: 22n,
    });
  });

  it("uses zero when the user and reservations are absent", async () => {
    mocks.findUnique.mockResolvedValue(null);
    mocks.uploadAggregate.mockResolvedValue({ bytes: null });

    await expect(getUserStorageUsed("user-1")).resolves.toEqual({
      committedBytes: 0n,
      reservedBytes: 0n,
      usedBytes: 0n,
    });
  });

  it("rejects uploads exceeding a configured user limit", async () => {
    mocks.findUnique.mockResolvedValue({
      storageLimitBytes: 100n,
      committedStorageBytes: 99n,
    });
    mocks.uploadAggregate.mockResolvedValue({ bytes: 0n });

    await expect(
      assertUserStorageQuotaAvailable("user-1", 2n),
    ).rejects.toBeInstanceOf(FilesError);
  });

  it("preserves zero as the existing unlimited-quota convention", async () => {
    mocks.findUnique.mockResolvedValue({ storageLimitBytes: 0n });

    await expect(
      assertUserStorageQuotaAvailable("user-1", 1_000n),
    ).resolves.toBeUndefined();
    expect(mocks.uploadAggregate).not.toHaveBeenCalled();
  });
});
