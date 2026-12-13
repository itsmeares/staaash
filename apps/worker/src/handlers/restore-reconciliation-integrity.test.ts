import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";

import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

const executorMocks = vi.hoisted(() => ({
  calculateStorageFileChecksum: vi.fn(),
  requireStorageRegularFile: vi.fn(),
}));

vi.mock("@staaash/db/reconciliation", () => ({}));
vi.mock("@staaash/db/storage-mutation-executor", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("@staaash/db/storage-mutation-executor")
  >()),
  calculateStorageFileChecksum: executorMocks.calculateStorageFileChecksum,
  requireStorageRegularFile: executorMocks.requireStorageRegularFile,
}));

const { collectRestoreReconciliationIssues } =
  await import("./restore-reconciliation.js");

// A folder that does not exist, so the orphan scan finds nothing on any machine.
const filesRoot = path.join(tmpdir(), `staaash-missing-${randomUUID()}`);

describe("restore reconciliation original integrity", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    executorMocks.requireStorageRegularFile.mockResolvedValue(
      path.join(filesRoot, "files/member/file.txt"),
    );
  });

  it("does not read file contents when metadata has no checksum", async () => {
    await expect(
      collectRestoreReconciliationIssues({
        filesRoot,
        fileRecords: [
          {
            id: "file-1",
            storageKey: "files/member/file.txt",
            contentChecksum: null,
          },
        ],
      }),
    ).resolves.toMatchObject({ missingOriginals: [] });

    expect(executorMocks.requireStorageRegularFile).toHaveBeenCalledWith(
      filesRoot,
      "files/member/file.txt",
    );
    expect(executorMocks.calculateStorageFileChecksum).not.toHaveBeenCalled();
  });
});
