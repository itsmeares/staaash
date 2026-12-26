import os from "node:os";
import { makeJob, storagePaths } from "../job.test-helper.js";
import path from "node:path";
import { mkdir, rm, symlink, utimes, writeFile } from "node:fs/promises";

import { createDb } from "@staaash/db/client";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { fakePool } from "@staaash/db/fake-pool";

vi.mock("@staaash/db/files-folder", () => ({
  isFilesFolderThere: async () => true,
}));
vi.mock("@staaash/db/reconciliation", () => ({
  verifyCommittedStorageUsage: vi.fn(async () => {}),
  rebuildFolderSizeTotals: vi.fn(async () => {}),
  completeRestoreReconciliationRun: vi.fn(async (value) => value),
  ensureRestoreReconciliationRun: vi.fn(async (value) => value),
  markRestoreReconciliationRunQueued: vi.fn(async (value) => value),
  markRestoreReconciliationRunRunning: vi.fn(async (value) => value),
}));
vi.mock("./storage-mutation-recovery.js", () => ({
  recoverStorageMutations: vi.fn(async () => {}),
}));

const {
  verifyCommittedStorageUsage,
  completeRestoreReconciliationRun,
  ensureRestoreReconciliationRun,
  markRestoreReconciliationRunRunning,
} = await import("@staaash/db/reconciliation");

const { collectRestoreReconciliationIssues, handleRestoreReconciliation } =
  await import("./restore-reconciliation.js");

type FileRecords = Parameters<
  typeof collectRestoreReconciliationIssues
>[0]["fileRecords"];

/** A drive with these files. `saved` hears each status the check writes. */
const drive = (
  files: () => Promise<unknown>,
  {
    saved,
    ...tables
  }: { saved: (status: object) => unknown } & Record<
    string,
    (...args: never[]) => unknown
  >,
) => ({
  client: createDb(
    fakePool({
      ...tables,
      File: (query, [status, , missingAt, ids]) =>
        query.startsWith("update")
          ? void saved({ ids, status, missingAt })
          : files(),
    }),
  ),
});

const missingOriginals = async (fileRecords: FileRecords, filesRoot: string) =>
  (await collectRestoreReconciliationIssues({ filesRoot, fileRecords }))
    .missingOriginals;

const job = (id: string) =>
  makeJob({
    id,
    kind: "restore.reconcile",
    dedupeKey: "restore.reconcile.manual",
  });

const madeRoots: string[] = [];
const createTempFilesRoot = () => {
  const root = path.join(
    os.tmpdir(),
    `staaash-restore-reconcile-${Date.now()}-${Math.random()}`,
  );
  madeRoots.push(root);
  return root;
};
afterEach(async () => {
  for (const root of madeRoots.splice(0)) {
    await rm(root, { recursive: true, force: true });
  }
});

const put = async (filesRoot: string, key: string, text = "ok") => {
  await mkdir(path.dirname(path.join(filesRoot, key)), { recursive: true });
  await writeFile(path.join(filesRoot, key), text);
};

describe("restore reconciliation worker handler", () => {
  it("stops on inconsistent usage before recovery can change storage", async () => {
    const failure = new Error(
      "Committed storage usage does not match file metadata.",
    );
    vi.mocked(verifyCommittedStorageUsage).mockRejectedValueOnce(failure);
    const filesRoot = createTempFilesRoot();
    await expect(
      handleRestoreReconciliation(job("blocked"), storagePaths(filesRoot), {
        client: createDb(fakePool({})),
      }),
    ).rejects.toBe(failure);
  });

  it("detects missing originals from DB metadata", async () => {
    const filesRoot = createTempFilesRoot();
    await put(filesRoot, "files/member/present.txt");

    await expect(
      missingOriginals(
        [
          {
            id: "file-1",
            storageKey: "files/member/present.txt",
          },
          {
            id: "file-2",
            storageKey: "files/member/missing.txt",
          },
        ],
        filesRoot,
      ),
    ).resolves.toEqual([
      {
        fileId: "file-2",
        storageKey: "files/…/missing.txt",
      },
    ]);
  });

  it("names no missing file from Locked, even one trashed from it", async () => {
    const filesRoot = createTempFilesRoot();
    await mkdir(filesRoot, { recursive: true });

    await expect(
      missingOriginals(
        [
          {
            id: "file-1",
            storageKey: "files/member/.staaash-locked/diary.txt",
            locked: true,
          },
          {
            id: "file-2",
            storageKey: ".trash/member/entry/diary.txt",
            locked: true,
          },
        ],
        filesRoot,
      ),
    ).resolves.toEqual([
      { fileId: "file-1", storageKey: "files/…/Locked item" },
      { fileId: "file-2", storageKey: ".trash/…/Locked item" },
    ]);
  });

  it("treats a symlinked original as missing even without a checksum", async () => {
    const filesRoot = createTempFilesRoot();
    const outside = `${filesRoot}-outside.txt`;
    await mkdir(path.join(filesRoot, "files", "member"), { recursive: true });
    await writeFile(outside, "private", "utf8");
    await symlink(
      outside,
      path.join(filesRoot, "files", "member", "linked.txt"),
      "file",
    );

    await expect(
      missingOriginals(
        [{ id: "file-link", storageKey: "files/member/linked.txt" }],
        filesRoot,
      ),
    ).resolves.toEqual([
      { fileId: "file-link", storageKey: "files/…/linked.txt" },
    ]);

    await rm(outside, { force: true });
  });

  it("detects unexplained files across committed and transitional namespaces", async () => {
    const filesRoot = createTempFilesRoot();
    await put(filesRoot, "files/member/known.txt");
    await put(filesRoot, "files/member/orphan.txt", "orphan");
    await put(filesRoot, ".trash/member/trashed-orphan.txt", "orphan");
    await put(filesRoot, "tmp/pending-delete/ignored.txt", "ignore me");
    await put(filesRoot, "tmp/locks/ignored.lock", "ignore me");
    await put(filesRoot, "tmp/ignored.upload", "ignore me");
    await put(filesRoot, "tmp/derivatives/ignored.tmp", "ignore me");
    await put(filesRoot, "tmp/quarantine/mutation/tree/nested.bin", "tracked");
    await put(
      filesRoot,
      "tmp/quarantine/mutation/tree2/not-tracked.bin",
      "orphan",
    );

    await expect(
      collectRestoreReconciliationIssues({
        filesRoot,
        fileRecords: [],
        additionalKnownStorageKeys: ["files/member/known.txt"],
        additionalKnownStoragePrefixes: ["tmp/quarantine/mutation/tree"],
      }).then((issues) => issues.orphanedStorageKeys),
    ).resolves.toEqual([
      "files/…/orphan.txt",
      ".trash/…/trashed-orphan.txt",
      "tmp/…/ignored.tmp",
      "tmp/ignored.upload",
      "tmp/…/ignored.lock",
      "tmp/…/ignored.txt",
      "tmp/…/not-tracked.bin",
    ]);
  });

  it("creates, runs, and completes reconciliation jobs", async () => {
    const filesRoot = createTempFilesRoot();
    const saved = vi.fn();
    await put(filesRoot, "files/member/known.txt");

    await handleRestoreReconciliation(
      makeJob({
        id: "job-1",
        kind: "restore.reconcile",
        payloadJson: {
          triggeredByUserId: "owner-1",
        },
        dedupeKey: "restore.reconcile.manual",
      }),
      storagePaths(filesRoot),
      drive(
        async () => {
          return [
            {
              id: "file-1",
              storageKey: "files/member/known.txt",
            },
          ];
        },
        { saved },
      ),
    );

    expect(ensureRestoreReconciliationRun).toHaveBeenCalledWith({
      triggeredByUserId: "owner-1",
      backgroundJobId: "job-1",
    });
    expect(markRestoreReconciliationRunRunning).toHaveBeenCalledWith("job-1");
    expect(saved).toHaveBeenCalledWith({
      ids: ["file-1"],
      status: "available",
      missingAt: null,
    });
    expect(completeRestoreReconciliationRun).toHaveBeenCalledWith("job-1", {
      missingOriginals: [],
      orphanedStorageKeys: [],
      mutationTrackedStorageKeys: [],
      recoveryRequiredMutations: [],
    });
  });

  it("marks missing originals and restores available status when bytes exist again", async () => {
    const filesRoot = createTempFilesRoot();
    const saved = vi.fn();
    await put(filesRoot, "files/member/restored.txt");
    await put(filesRoot, "files/member/orphan.txt", "orphan");
    await put(filesRoot, ".trash/member/trashed-orphan.txt", "orphan");

    await handleRestoreReconciliation(
      job("job-2"),
      storagePaths(filesRoot),
      drive(
        async () => {
          return [
            {
              id: "file-restored",
              storageKey: "files/member/restored.txt",
            },
            {
              id: "file-missing",
              storageKey: "files/member/missing.txt",
            },
          ];
        },
        { saved },
      ),
    );

    expect(saved).toHaveBeenCalledWith({
      ids: ["file-restored"],
      status: "available",
      missingAt: null,
    });
    expect(saved).toHaveBeenCalledWith({
      ids: ["file-missing"],
      status: "missing",
      missingAt: expect.any(Date),
    });
    expect(completeRestoreReconciliationRun).toHaveBeenCalledWith("job-2", {
      missingOriginals: [
        {
          fileId: "file-missing",
          storageKey: "files/…/missing.txt",
        },
      ],
      orphanedStorageKeys: [
        "files/…/orphan.txt",
        ".trash/…/trashed-orphan.txt",
      ],
      mutationTrackedStorageKeys: [],
      recoveryRequiredMutations: [],
    });
  });

  it("does not overwrite storage status for unresolved mutation files", async () => {
    const filesRoot = createTempFilesRoot();
    const saved = vi.fn();
    await put(filesRoot, "files/member/blocked.txt");

    await handleRestoreReconciliation(
      job("job-unresolved"),
      storagePaths(filesRoot),
      drive(
        async () => {
          return [
            {
              id: "file-blocked",
              storageKey: "files/member/blocked.txt",
            },
          ];
        },
        {
          saved,
          StorageMutationEntity: async () => {
            return [{ entityId: "file-blocked" }];
          },
        },
      ),
    );

    expect(saved).not.toHaveBeenCalled();
  });

  describe("changes while the check runs", () => {
    const before = {
      id: "file-renamed",
      storageKey: "files/member/Original.txt",
      storageRevision: 0,
    };
    const renamedOnDisk = async () => {
      const filesRoot = createTempFilesRoot();
      await put(filesRoot, "files/member/Renamed.txt");
      return filesRoot;
    };
    const expectNothingReported = (
      jobId: string,
      saved: ReturnType<typeof vi.fn>,
    ) => {
      expect(saved).not.toHaveBeenCalled();
      expect(completeRestoreReconciliationRun).toHaveBeenLastCalledWith(
        jobId,
        expect.objectContaining({
          missingOriginals: [],
          orphanedStorageKeys: [],
        }),
      );
    };

    it("keeps a file that was renamed after its row was read", async () => {
      const filesRoot = await renamedOnDisk();
      const saved = vi.fn();
      const findMany = vi
        .fn()
        .mockResolvedValueOnce([before])
        .mockResolvedValue([
          {
            ...before,
            storageKey: "files/member/Renamed.txt",
            storageRevision: 1,
          },
        ]);

      await handleRestoreReconciliation(
        job("job-renamed"),
        storagePaths(filesRoot),
        drive(findMany, { saved }),
      );

      expectNothingReported("job-renamed", saved);
    });

    it("keeps a file that was moved to trash after its row was read", async () => {
      const filesRoot = createTempFilesRoot();
      const trashedKey = ".trash/member/Original.txt";
      await put(filesRoot, trashedKey);
      const saved = vi.fn();
      const findMany = vi
        .fn()
        .mockResolvedValueOnce([before])
        .mockResolvedValue([
          { ...before, storageKey: trashedKey, storageRevision: 1 },
        ]);

      await handleRestoreReconciliation(
        job("job-trashed"),
        storagePaths(filesRoot),
        drive(findMany, { saved }),
      );

      expectNothingReported("job-trashed", saved);
    });

    it("keeps a file whose rename ends between the journal and file reads", async () => {
      const filesRoot = await renamedOnDisk();
      const saved = vi.fn();
      let fileReads = 0;
      let renameDone = false;
      // Active only on the second journal read, until the file rows are read.
      const whileRenaming = <T>(row: T) => {
        let calls = 0;
        return async () => (++calls === 2 && !renameDone ? [row] : []);
      };

      await handleRestoreReconciliation(
        job("job-rename-ends"),
        storagePaths(filesRoot),
        drive(
          async () => {
            if (++fileReads === 2) renameDone = true;
            return [before];
          },
          {
            saved,
            StorageMutationEntity: whileRenaming({ entityId: "file-renamed" }),
            StorageMutationStep: whileRenaming({
              action: "rename",
              expectedNodeType: "file",
              sourceKey: "files/member/Original.txt",
              targetKey: "files/member/Renamed.txt",
            }),
          },
        ),
      );

      expectNothingReported("job-rename-ends", saved);
    });

    it("keeps a file whose rename is still running at the end", async () => {
      const filesRoot = await renamedOnDisk();
      const saved = vi.fn();
      const running = <T>(row: T) =>
        vi.fn().mockResolvedValueOnce([]).mockResolvedValue([row]);

      await handleRestoreReconciliation(
        job("job-renaming"),
        storagePaths(filesRoot),
        drive(async () => [before], {
          saved,
          StorageMutationEntity: running({ entityId: "file-renamed" }),
          StorageMutationStep: running({
            action: "rename",
            expectedNodeType: "file",
            sourceKey: "files/member/Original.txt",
            targetKey: "files/member/Renamed.txt",
          }),
        }),
      );

      expectNothingReported("job-renaming", saved);
    });
    it("does not report a temp file that is gone before the check ends", async () => {
      const filesRoot = createTempFilesRoot();
      const upload = path.join(filesRoot, "tmp", "uploads", "upload-1.part");
      await mkdir(path.dirname(upload), { recursive: true });
      await writeFile(upload, "partial", "utf8");
      let fileReads = 0;

      await handleRestoreReconciliation(
        job("job-temp-gone"),
        storagePaths(filesRoot),
        drive(
          async () => {
            if (++fileReads === 2) await rm(upload);
            return [];
          },
          { saved: vi.fn() },
        ),
      );

      expect(completeRestoreReconciliationRun).toHaveBeenLastCalledWith(
        "job-temp-gone",
        expect.objectContaining({ orphanedStorageKeys: [] }),
      );
    });
  });

  it("does not classify live worker and generated temp files as orphans", async () => {
    const filesRoot = createTempFilesRoot();
    const heartbeatPath = path.join(filesRoot, "tmp", "worker-heartbeat.json");
    const derivativeTemp = path.join(
      filesRoot,
      "tmp",
      "derivatives",
      "derivative-1.jpg.tmp",
    );
    const archiveTemp = path.join(
      filesRoot,
      "tmp",
      "archives",
      "archive-1.zip.tmp",
    );
    const probe = path.join(filesRoot, "tmp", "capability", "probe-current");
    const upload = path.join(filesRoot, "tmp", "current.upload");
    const leftOver = path.join(filesRoot, "tmp", "left-over.upload");
    for (const target of [
      heartbeatPath,
      derivativeTemp,
      archiveTemp,
      probe,
      upload,
      leftOver,
    ]) {
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, "live", "utf8");
    }
    const earlier = new Date(Date.now() - 2 * 60_000);
    await utimes(leftOver, earlier, earlier);
    const saved = vi.fn();

    await handleRestoreReconciliation(
      job("job-live-files"),
      storagePaths(filesRoot),
      drive(async () => [], {
        saved,
        MediaDerivative: async () => [
          {
            id: "derivative-1",
            fileId: "file-1",
            kind: "preview",
            profile: "default",
            storageKey: null,
          },
        ],
        BackgroundJob: async () => [
          {
            kind: "media.derivative.generate",
            dedupeKey: "media.derivative.generate:file-1:preview:default",
          },
          {
            kind: "zip.archive.generate",
            dedupeKey: "zip.archive.generate:archive-1",
          },
        ],
      }),
    );

    expect(completeRestoreReconciliationRun).toHaveBeenLastCalledWith(
      "job-live-files",
      expect.objectContaining({
        orphanedStorageKeys: ["tmp/left-over.upload"],
      }),
    );
  });
});
