import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

const db = vi.hoisted(() => ({
  claimDueBackgroundJob: vi.fn(),
  findBackgroundJobById: vi.fn(),
  heartbeatWorkerInstance: vi.fn(async () => undefined),
  markBackgroundJobFailed: vi.fn(),
  markBackgroundJobSucceeded: vi.fn(async () => undefined),
  markBackgroundJobTerminal: vi.fn(),
  recordBackgroundJobEvent: vi.fn(async () => undefined),
  renewBackgroundJobLease: vi.fn(async () => undefined),
}));
const registry = vi.hoisted(() => ({
  run: vi.fn(async () => undefined),
  scheduleNextPeriodicRun: vi.fn(async () => undefined),
}));

vi.mock("@staaash/db/files-folder", () => ({
  isFilesFolderThere: async () => true,
}));
vi.mock("@staaash/db/jobs", () => ({
  BACKGROUND_JOB_LEASE_MS: 60_000,
  BACKGROUND_JOB_STATE_CHANGED_CHANNEL: "staaash_job_state_changed",
  ...db,
}));
vi.mock("@staaash/db/reconciliation", () => ({
  failRestoreReconciliationRun: vi.fn(),
  markRestoreReconciliationRunQueued: vi.fn(),
}));
vi.mock("./handlers/storage-mutation-recovery.js", () => ({
  recoverStorageMutations: vi.fn(),
}));
vi.mock("./job-registry.js", () => ({
  getJobRegistryEntry: () => ({
    timeoutMs: 60_000,
    cancellable: false,
    parsePayload: () => ({}),
    run: registry.run,
  }),
  scheduleNextPeriodicRun: registry.scheduleNextPeriodicRun,
  schedulePeriodicJobs: vi.fn(),
}));

import { WorkerRunner } from "./runner";

const job = { id: "job-1", kind: "media.derivative.generate", payloadJson: {} };
const runner = () =>
  new WorkerRunner({
    workerId: "worker-1",
    storagePaths: {} as never,
  });

describe("worker runner", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    db.claimDueBackgroundJob.mockResolvedValueOnce(job);
  });

  // A handler that stops early used to leave the job running; the lease then
  // ran out and the job was claimed again every minute, forever.
  it("finishes a job whose handler stops early without a cancellation", async () => {
    db.findBackgroundJobById.mockResolvedValue({ ...job, status: "running" });
    registry.run.mockResolvedValueOnce({ cancelled: true } as never);

    await runner().processNextJob();

    expect(db.markBackgroundJobSucceeded).toHaveBeenCalledWith({
      jobId: "job-1",
      workerId: "worker-1",
    });
  });

  it("keeps a finished job finished when its next run cannot be scheduled", async () => {
    db.findBackgroundJobById.mockResolvedValue({ ...job, status: "running" });
    registry.scheduleNextPeriodicRun.mockRejectedValueOnce(new Error("busy"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);

    await runner().processNextJob();

    expect(db.markBackgroundJobSucceeded).toHaveBeenCalled();
    expect(db.markBackgroundJobFailed).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledOnce();
    warn.mockRestore();
  });

  it("leaves a cancelled job cancelled", async () => {
    db.findBackgroundJobById.mockResolvedValue({ ...job, status: "cancelled" });

    await runner().processNextJob();

    expect(db.markBackgroundJobSucceeded).not.toHaveBeenCalled();
    expect(db.recordBackgroundJobEvent).toHaveBeenCalledWith(
      expect.objectContaining({ type: "cancel_ack" }),
    );
  });
});

it.each(["return", "reject"])(
  "does not mark a timed-out handler as successful after %s",
  async (mode) => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    db.claimDueBackgroundJob.mockResolvedValueOnce(job);
    try {
      db.findBackgroundJobById.mockResolvedValue({ ...job, status: "running" });
      const { StorageAdmissionCancelledError } =
        await import("@staaash/db/storage-transactions");
      registry.run.mockImplementationOnce(async (...args: unknown[]) => {
        const context = args[2] as { signal: AbortSignal };
        await new Promise<void>((resolve, reject) =>
          context.signal.addEventListener(
            "abort",
            () =>
              mode === "return"
                ? resolve()
                : reject(new StorageAdmissionCancelledError()),
            { once: true },
          ),
        );
      });
      const processing = runner().processNextJob();
      await vi.advanceTimersByTimeAsync(60_000);
      await processing;
      expect(db.markBackgroundJobSucceeded).not.toHaveBeenCalled();
      expect(db.markBackgroundJobTerminal).toHaveBeenCalledWith(
        expect.objectContaining({ jobId: "job-1", errorCode: "timeout" }),
      );
    } finally {
      vi.useRealTimers();
    }
  },
);
