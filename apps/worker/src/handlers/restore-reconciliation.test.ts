import os from "node:os";
import path from "node:path";
import { mkdir, rm, symlink, writeFile } from "node:fs/promises";

import type { BackgroundJobRecord } from "@staaash/db/jobs";
import { describe, expect, it, vi } from "vite-plus/test";

vi.mock("@staaash/db/reconciliation", () => ({
  verifyCommittedStorageUsage: vi.fn(async () => {}),
  completeRestoreReconciliationRun: vi.fn(async (value) => value),
  ensureRestoreReconciliationRun: vi.fn(async (value) => value),
  markRestoreReconciliationRunQueued: vi.fn(async (value) => value),
  markRestoreReconciliationRunRunning: vi.fn(async (value) => value),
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

const missingOriginals = async (fileRecords: FileRecords, filesRoot: string) =>
  (await collectRestoreReconciliationIssues({ filesRoot, fileRecords }))
    .missingOriginals;

const createTempFilesRoot = () =>
  path.join(
    os.tmpdir(),
    `staaash-restore-reconcile-${Date.now()}-${Math.random()}`,
  );

describe("restore reconciliation worker handler", () => {
  it("stops on inconsistent usage before recovery can change storage", async () => {
    const failure = new Error(
      "Committed storage usage does not match file metadata.",
    );
    vi.mocked(verifyCommittedStorageUsage).mockRejectedValueOnce(failure);
    const filesRoot = createTempFilesRoot();
    await expect(
      handleRestoreReconciliation(
        {
          id: "blocked",
          kind: "restore.reconcile",
          status: "running",
          payloadJson: {},
          dedupeKey: null,
          runAt: new Date(),
          lockedAt: null,
          lockedBy: null,
          attemptCount: 1,
          maxAttempts: 5,
          lastError: null,
          createdAt: new Date(),
          updatedAt: new Date(),
        },
        {
          filesRoot,
          tmpRoot: path.join(filesRoot, "tmp"),
          heartbeatPath: path.join(filesRoot, "heartbeat"),
          pendingDeleteRoot: path.join(filesRoot, "pending-delete"),
          uploadStagingTtlMs: 1,
        },
      ),
    ).rejects.toBe(failure);
  });

  it("detects missing originals from DB metadata", async () => {
    const filesRoot = createTempFilesRoot();
    await mkdir(path.join(filesRoot, "files", "member"), {
      recursive: true,
    });
    await writeFile(
      path.join(filesRoot, "files", "member", "present.txt"),
      "ok",
      "utf8",
    );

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

    await rm(filesRoot, { recursive: true, force: true });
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
            folder: { locked: true },
          },
          {
            id: "file-2",
            storageKey: ".trash/member/entry/diary.txt",
            folder: null,
            trashEntry: { locked: true },
          },
        ],
        filesRoot,
      ),
    ).resolves.toEqual([
      { fileId: "file-1", storageKey: "files/…/Locked item" },
      { fileId: "file-2", storageKey: ".trash/…/Locked item" },
    ]);

    await rm(filesRoot, { recursive: true, force: true });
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

    await rm(filesRoot, { recursive: true, force: true });
    await rm(outside, { force: true });
  });

  it("detects unexplained files across committed and transitional namespaces", async () => {
    const filesRoot = createTempFilesRoot();
    await mkdir(path.join(filesRoot, "files", "member"), {
      recursive: true,
    });
    await mkdir(path.join(filesRoot, ".trash", "member"), {
      recursive: true,
    });
    await mkdir(path.join(filesRoot, "tmp", "pending-delete"), {
      recursive: true,
    });
    await mkdir(path.join(filesRoot, "tmp", "locks"), {
      recursive: true,
    });
    await mkdir(path.join(filesRoot, "tmp", "derivatives"), {
      recursive: true,
    });
    await writeFile(
      path.join(filesRoot, "files", "member", "known.txt"),
      "ok",
      "utf8",
    );
    await writeFile(
      path.join(filesRoot, "files", "member", "orphan.txt"),
      "orphan",
      "utf8",
    );
    await writeFile(
      path.join(filesRoot, ".trash", "member", "trashed-orphan.txt"),
      "orphan",
      "utf8",
    );
    await writeFile(
      path.join(filesRoot, "tmp", "pending-delete", "ignored.txt"),
      "ignore me",
      "utf8",
    );
    await writeFile(
      path.join(filesRoot, "tmp", "locks", "ignored.lock"),
      "ignore me",
      "utf8",
    );
    await writeFile(
      path.join(filesRoot, "tmp", "ignored.upload"),
      "ignore me",
      "utf8",
    );
    await writeFile(
      path.join(filesRoot, "tmp", "derivatives", "ignored.tmp"),
      "ignore me",
      "utf8",
    );
    await mkdir(path.join(filesRoot, "tmp", "quarantine", "mutation", "tree"), {
      recursive: true,
    });
    await writeFile(
      path.join(
        filesRoot,
        "tmp",
        "quarantine",
        "mutation",
        "tree",
        "nested.bin",
      ),
      "tracked",
      "utf8",
    );
    await mkdir(
      path.join(filesRoot, "tmp", "quarantine", "mutation", "tree2"),
      {
        recursive: true,
      },
    );
    await writeFile(
      path.join(
        filesRoot,
        "tmp",
        "quarantine",
        "mutation",
        "tree2",
        "not-tracked.bin",
      ),
      "orphan",
      "utf8",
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

    await rm(filesRoot, { recursive: true, force: true });
  });

  it("collects both missing originals and orphans", async () => {
    const filesRoot = createTempFilesRoot();
    await mkdir(path.join(filesRoot, "files", "member"), {
      recursive: true,
    });
    await writeFile(
      path.join(filesRoot, "files", "member", "known.txt"),
      "ok",
      "utf8",
    );
    await writeFile(
      path.join(filesRoot, "files", "member", "orphan.txt"),
      "orphan",
      "utf8",
    );

    await expect(
      collectRestoreReconciliationIssues({
        filesRoot,
        fileRecords: [
          {
            id: "file-1",
            storageKey: "files/member/known.txt",
          },
          {
            id: "file-2",
            storageKey: "files/member/missing.txt",
          },
        ],
      }),
    ).resolves.toEqual({
      missingOriginals: [
        {
          fileId: "file-2",
          storageKey: "files/…/missing.txt",
        },
      ],
      orphanedStorageKeys: ["files/…/orphan.txt"],
    });

    await rm(filesRoot, { recursive: true, force: true });
  });

  it("creates, runs, and completes reconciliation jobs", async () => {
    const filesRoot = createTempFilesRoot();
    const updateMany = vi.fn(async () => ({ count: 1 }));
    await mkdir(path.join(filesRoot, "files", "member"), {
      recursive: true,
    });
    await writeFile(
      path.join(filesRoot, "files", "member", "known.txt"),
      "ok",
      "utf8",
    );

    await handleRestoreReconciliation(
      {
        id: "job-1",
        kind: "restore.reconcile",
        status: "running",
        payloadJson: {
          triggeredByUserId: "owner-1",
        },
        dedupeKey: "restore.reconcile.manual",
        runAt: new Date(),
        lockedAt: null,
        lockedBy: null,
        attemptCount: 1,
        maxAttempts: 5,
        lastError: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      },
      {
        filesRoot,
        tmpRoot: path.join(filesRoot, "tmp"),
        heartbeatPath: path.join(filesRoot, "tmp", "worker-heartbeat.json"),
        pendingDeleteRoot: path.join(filesRoot, "tmp", "pending-delete"),
        uploadStagingTtlMs: 1,
      },
      {
        file: {
          async findMany() {
            return [
              {
                id: "file-1",
                storageKey: "files/member/known.txt",
              },
            ];
          },
          updateMany,
        },
      },
    );

    expect(ensureRestoreReconciliationRun).toHaveBeenCalledWith({
      triggeredByUserId: "owner-1",
      backgroundJobId: "job-1",
    });
    expect(markRestoreReconciliationRunRunning).toHaveBeenCalledWith({
      backgroundJobId: "job-1",
    });
    expect(updateMany).toHaveBeenCalledWith({
      where: {
        id: {
          in: ["file-1"],
        },
      },
      data: {
        storageStatus: "available",
        storageCheckedAt: expect.any(Date),
        storageMissingAt: null,
      },
    });
    expect(completeRestoreReconciliationRun).toHaveBeenCalledWith({
      backgroundJobId: "job-1",
      details: {
        missingOriginals: [],
        orphanedStorageKeys: [],
        mutationTrackedStorageKeys: [],
        recoveryRequiredMutations: [],
      },
    });

    await rm(filesRoot, { recursive: true, force: true });
  });

  it("marks missing originals and restores available status when bytes exist again", async () => {
    const filesRoot = createTempFilesRoot();
    const updateMany = vi.fn(async () => ({ count: 1 }));
    await mkdir(path.join(filesRoot, "files", "member"), {
      recursive: true,
    });
    await mkdir(path.join(filesRoot, ".trash", "member"), {
      recursive: true,
    });
    await writeFile(
      path.join(filesRoot, "files", "member", "restored.txt"),
      "ok",
      "utf8",
    );
    await writeFile(
      path.join(filesRoot, "files", "member", "orphan.txt"),
      "orphan",
      "utf8",
    );
    await writeFile(
      path.join(filesRoot, ".trash", "member", "trashed-orphan.txt"),
      "orphan",
      "utf8",
    );

    await handleRestoreReconciliation(
      {
        id: "job-2",
        kind: "restore.reconcile",
        status: "running",
        payloadJson: {},
        dedupeKey: "restore.reconcile.manual",
        runAt: new Date(),
        lockedAt: null,
        lockedBy: null,
        attemptCount: 1,
        maxAttempts: 5,
        lastError: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      },
      {
        filesRoot,
        tmpRoot: path.join(filesRoot, "tmp"),
        heartbeatPath: path.join(filesRoot, "tmp", "worker-heartbeat.json"),
        pendingDeleteRoot: path.join(filesRoot, "tmp", "pending-delete"),
        uploadStagingTtlMs: 1,
      },
      {
        file: {
          async findMany() {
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
          updateMany,
        },
      },
    );

    expect(updateMany).toHaveBeenCalledWith({
      where: {
        id: {
          in: ["file-restored"],
        },
      },
      data: {
        storageStatus: "available",
        storageCheckedAt: expect.any(Date),
        storageMissingAt: null,
      },
    });
    expect(updateMany).toHaveBeenCalledWith({
      where: {
        id: {
          in: ["file-missing"],
        },
      },
      data: {
        storageStatus: "missing",
        storageCheckedAt: expect.any(Date),
        storageMissingAt: expect.any(Date),
      },
    });
    expect(completeRestoreReconciliationRun).toHaveBeenCalledWith({
      backgroundJobId: "job-2",
      details: {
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
      },
    });

    await rm(filesRoot, { recursive: true, force: true });
  });

  it("does not overwrite storage status for unresolved mutation files", async () => {
    const filesRoot = createTempFilesRoot();
    const updateMany = vi.fn(async () => ({ count: 1 }));
    await mkdir(path.join(filesRoot, "files", "member"), { recursive: true });
    await writeFile(
      path.join(filesRoot, "files", "member", "blocked.txt"),
      "ok",
      "utf8",
    );

    await handleRestoreReconciliation(
      {
        id: "job-unresolved",
        kind: "restore.reconcile",
        status: "running",
        payloadJson: {},
        dedupeKey: "restore.reconcile.manual",
        runAt: new Date(),
        lockedAt: null,
        lockedBy: null,
        attemptCount: 1,
        maxAttempts: 5,
        lastError: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      },
      {
        filesRoot,
        tmpRoot: path.join(filesRoot, "tmp"),
        heartbeatPath: path.join(filesRoot, "tmp", "worker-heartbeat.json"),
        pendingDeleteRoot: path.join(filesRoot, "tmp", "pending-delete"),
        uploadStagingTtlMs: 1,
      },
      {
        file: {
          async findMany() {
            return [
              {
                id: "file-blocked",
                storageKey: "files/member/blocked.txt",
              },
            ];
          },
          updateMany,
        },
        storageMutationEntity: {
          async findMany() {
            return [{ entityId: "file-blocked" }];
          },
        },
      },
    );

    expect(updateMany).not.toHaveBeenCalled();
    await rm(filesRoot, { recursive: true, force: true });
  });

  describe("changes while the check runs", () => {
    const job = (id: string): BackgroundJobRecord => ({
      id,
      kind: "restore.reconcile",
      status: "running",
      payloadJson: {},
      dedupeKey: "restore.reconcile.manual",
      runAt: new Date(),
      lockedAt: null,
      lockedBy: null,
      attemptCount: 1,
      maxAttempts: 5,
      lastError: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    const paths = (filesRoot: string) => ({
      filesRoot,
      tmpRoot: path.join(filesRoot, "tmp"),
      heartbeatPath: path.join(filesRoot, "tmp", "worker-heartbeat.json"),
      pendingDeleteRoot: path.join(filesRoot, "tmp", "pending-delete"),
      uploadStagingTtlMs: 1,
    });
    const before = {
      id: "file-renamed",
      storageKey: "files/member/Original.txt",
      storageRevision: 0,
    };
    const renamedOnDisk = async () => {
      const filesRoot = createTempFilesRoot();
      await mkdir(path.join(filesRoot, "files", "member"), { recursive: true });
      await writeFile(
        path.join(filesRoot, "files", "member", "Renamed.txt"),
        "ok",
        "utf8",
      );
      return filesRoot;
    };
    const expectNothingReported = (
      jobId: string,
      updateMany: ReturnType<typeof vi.fn>,
    ) => {
      expect(updateMany).not.toHaveBeenCalled();
      expect(completeRestoreReconciliationRun).toHaveBeenLastCalledWith({
        backgroundJobId: jobId,
        details: expect.objectContaining({
          missingOriginals: [],
          orphanedStorageKeys: [],
        }),
      });
    };

    it("keeps a file that was renamed after its row was read", async () => {
      const filesRoot = await renamedOnDisk();
      const updateMany = vi.fn(async () => ({ count: 1 }));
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

      await handleRestoreReconciliation(job("job-renamed"), paths(filesRoot), {
        file: { findMany, updateMany },
      });

      expectNothingReported("job-renamed", updateMany);
      await rm(filesRoot, { recursive: true, force: true });
    });

    it("keeps a file that was moved to trash after its row was read", async () => {
      const filesRoot = createTempFilesRoot();
      const trashedKey = ".trash/member/Original.txt";
      await mkdir(path.join(filesRoot, ".trash", "member"), {
        recursive: true,
      });
      await writeFile(path.join(filesRoot, trashedKey), "ok", "utf8");
      const updateMany = vi.fn(async () => ({ count: 1 }));
      const findMany = vi
        .fn()
        .mockResolvedValueOnce([before])
        .mockResolvedValue([
          { ...before, storageKey: trashedKey, storageRevision: 1 },
        ]);

      await handleRestoreReconciliation(job("job-trashed"), paths(filesRoot), {
        file: { findMany, updateMany },
      });

      expectNothingReported("job-trashed", updateMany);
      await rm(filesRoot, { recursive: true, force: true });
    });

    it("keeps a file whose rename ends between the journal and file reads", async () => {
      const filesRoot = await renamedOnDisk();
      const updateMany = vi.fn(async () => ({ count: 1 }));
      let fileReads = 0;
      let renameDone = false;
      // Active only on the second journal read, until the file rows are read.
      const whileRenaming = <T>(row: T) => {
        let calls = 0;
        return async () => (++calls === 2 && !renameDone ? [row] : []);
      };

      await handleRestoreReconciliation(
        job("job-rename-ends"),
        paths(filesRoot),
        {
          file: {
            async findMany() {
              if (++fileReads === 2) renameDone = true;
              return [before];
            },
            updateMany,
          },
          storageMutationEntity: {
            findMany: whileRenaming({ entityId: "file-renamed" }),
          },
          storageMutationStep: {
            findMany: whileRenaming({
              action: "rename",
              expectedNodeType: "file",
              sourceKey: "files/member/Original.txt",
              targetKey: "files/member/Renamed.txt",
            }),
          },
        },
      );

      expectNothingReported("job-rename-ends", updateMany);
      await rm(filesRoot, { recursive: true, force: true });
    });

    it("keeps a file whose rename is still running at the end", async () => {
      const filesRoot = await renamedOnDisk();
      const updateMany = vi.fn(async () => ({ count: 1 }));
      const running = <T>(row: T) =>
        vi.fn().mockResolvedValueOnce([]).mockResolvedValue([row]);

      await handleRestoreReconciliation(job("job-renaming"), paths(filesRoot), {
        file: { findMany: async () => [before], updateMany },
        storageMutationEntity: {
          findMany: running({ entityId: "file-renamed" }),
        },
        storageMutationStep: {
          findMany: running({
            action: "rename",
            expectedNodeType: "file",
            sourceKey: "files/member/Original.txt",
            targetKey: "files/member/Renamed.txt",
          }),
        },
      });

      expectNothingReported("job-renaming", updateMany);
      await rm(filesRoot, { recursive: true, force: true });
    });
    it("does not report a temp file that is gone before the check ends", async () => {
      const filesRoot = createTempFilesRoot();
      const upload = path.join(filesRoot, "tmp", "uploads", "upload-1.part");
      await mkdir(path.dirname(upload), { recursive: true });
      await writeFile(upload, "partial", "utf8");
      let fileReads = 0;

      await handleRestoreReconciliation(
        job("job-temp-gone"),
        paths(filesRoot),
        {
          file: {
            async findMany() {
              if (++fileReads === 2) await rm(upload);
              return [];
            },
            updateMany: vi.fn(async () => ({ count: 0 })),
          },
        },
      );

      expect(completeRestoreReconciliationRun).toHaveBeenLastCalledWith({
        backgroundJobId: "job-temp-gone",
        details: expect.objectContaining({ orphanedStorageKeys: [] }),
      });
      await rm(filesRoot, { recursive: true, force: true });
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
    for (const target of [heartbeatPath, derivativeTemp, archiveTemp, probe]) {
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, "live", "utf8");
    }
    const updateMany = vi.fn(async () => ({ count: 0 }));

    await handleRestoreReconciliation(
      {
        id: "job-live-files",
        kind: "restore.reconcile",
        status: "running",
        payloadJson: {},
        dedupeKey: "restore.reconcile.manual",
        runAt: new Date(),
        lockedAt: null,
        lockedBy: null,
        attemptCount: 1,
        maxAttempts: 5,
        lastError: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      },
      {
        filesRoot,
        tmpRoot: path.join(filesRoot, "tmp"),
        heartbeatPath,
        pendingDeleteRoot: path.join(filesRoot, "tmp", "pending-delete"),
        uploadStagingTtlMs: 1,
      },
      {
        file: { findMany: async () => [], updateMany },
        mediaDerivative: {
          findMany: async () => [
            {
              id: "derivative-1",
              fileId: "file-1",
              kind: "preview",
              profile: "default",
              storageKey: null,
            },
          ],
        },
        backgroundJob: {
          findMany: async () => [
            {
              kind: "media.derivative.generate",
              dedupeKey: "media.derivative.generate:file-1:preview:default",
            },
            {
              kind: "zip.archive.generate",
              dedupeKey: "zip.archive.generate:archive-1",
            },
          ],
        },
      },
    );

    expect(completeRestoreReconciliationRun).toHaveBeenLastCalledWith({
      backgroundJobId: "job-live-files",
      details: expect.objectContaining({ orphanedStorageKeys: [] }),
    });
    await rm(filesRoot, { recursive: true, force: true });
  });
});
