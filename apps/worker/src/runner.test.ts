import type { JobContext } from "./job-context.js";
import { makeJob } from "./job.test-helper.js";
import type { BackgroundJobRecord, BackgroundJobLane } from "@staaash/db/jobs";
import type { NotificationSubscriber } from "@staaash/db/notifications";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vite-plus/test";

const mocks = vi.hoisted(() => ({
  run: vi.fn(),
  find: vi.fn(),
  succeeded: vi.fn(),
  terminal: vi.fn(),
  event: vi.fn().mockResolvedValue(undefined),
  claim: vi.fn(),
  heartbeat: vi.fn(),
  close: vi.fn(),
  recover: vi.fn().mockResolvedValue(0),
  due: vi.fn().mockResolvedValue(null),
  schedule: vi.fn().mockResolvedValue(undefined),
  scheduleNext: vi.fn().mockResolvedValue(undefined),
  renew: vi.fn().mockResolvedValue(undefined),
  subscribers: [] as NotificationSubscriber[],
  wakes: [] as (() => void)[],
  wake: () => {},
}));
// The fake clock does not replace node:timers/promises.
vi.mock("node:timers/promises", () => ({
  setTimeout: (
    ms: number,
    value: unknown,
    options?: { signal?: AbortSignal },
  ) =>
    new Promise((resolve, reject) => {
      const signal = options?.signal;
      const abort = () => {
        clearTimeout(timer);
        reject(new DOMException("Aborted", "AbortError"));
      };
      const timer = setTimeout(() => {
        signal?.removeEventListener("abort", abort);
        resolve(value);
      }, ms);
      if (signal?.aborted) abort();
      else signal?.addEventListener("abort", abort, { once: true });
    }),
}));
vi.mock("@staaash/db/files-folder", () => ({
  isFilesFolderThere: async () => true,
}));
vi.mock("@staaash/db/jobs", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@staaash/db/jobs")>()),
  claimDueBackgroundJob: mocks.claim,
  heartbeatWorkerInstance: mocks.heartbeat,
  findBackgroundJobById: mocks.find,
  markBackgroundJobSucceeded: mocks.succeeded,
  markBackgroundJobTerminal: mocks.terminal,
  recordBackgroundJobEvent: mocks.event,
  renewBackgroundJobLease: mocks.renew,
}));
vi.mock("./job-registry.js", () => ({
  getJobRegistryEntry: () => ({
    timeoutMs: 60000,
    cancellable: true,
    parsePayload: () => {},
    run: mocks.run,
  }),
  scheduleNextPeriodicRun: mocks.scheduleNext,
  schedulePeriodicJobs: mocks.schedule,
}));
vi.mock("./handlers/storage-mutation-recovery.js", () => ({
  recoverStorageMutations: mocks.recover,
}));
vi.mock("@staaash/db/storage-mutations", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@staaash/db/storage-mutations")>()),
  nextStorageMutationDueAt: mocks.due,
}));
vi.mock("@staaash/db/notifications", () => ({
  listenForNotifications: (subscriber: NotificationSubscriber) => {
    mocks.wake = () =>
      subscriber.onNotification("staaash_job_state_changed", "");
    mocks.subscribers.push(subscriber);
    mocks.wakes.push(mocks.wake);
    return mocks.close;
  },
}));

import { StorageAdmissionCancelledError } from "@staaash/db/storage-transactions";
import { WorkerRunner } from "./runner.js";

const makeRunner = (lane: BackgroundJobLane = "general") =>
  new WorkerRunner({
    workerId: `test-${lane}`,
    lane,
    storagePaths: {
      filesRoot: "/unused",
      tmpRoot: "/unused/tmp",
      heartbeatPath: "/unused/heartbeat",
      uploadStagingTtlMs: 1000,
    },
  });
function startRunner(lane?: BackgroundJobLane) {
  const runner = makeRunner(lane);
  const running = runner.start();
  return async () => {
    const stopped = runner.stop();
    await vi.advanceTimersByTimeAsync(1000);
    await Promise.all([running, stopped]);
  };
}
const movePolls = () =>
  mocks.recover.mock.calls.filter(
    ([options]) => (options as { kinds: string[] }).kinds[0] === "batch_move",
  ).length;
const flush = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  mocks.subscribers = [];
  mocks.wakes = [];
  mocks.run.mockReset();
  mocks.find.mockResolvedValue({ status: "running" });
  mocks.claim.mockReset().mockResolvedValue(null);
  mocks.due.mockReset().mockResolvedValue(null);
  mocks.heartbeat.mockResolvedValue(undefined);
});
afterEach(() => {
  vi.useRealTimers();
});

describe("worker idle wake-up", () => {
  it("interrupts the longest idle wait and coalesces a notification burst", async () => {
    const stop = startRunner();
    await vi.advanceTimersByTimeAsync(30_000);
    const before = mocks.claim.mock.calls.length;
    expect(before).toBe(5);
    for (let i = 0; i < 100; i++) mocks.wake();
    await flush();
    expect(mocks.claim).toHaveBeenCalledTimes(before + 1);
    await vi.advanceTimersByTimeAsync(100);
    expect(mocks.claim).toHaveBeenCalledTimes(before + 1);
    await stop();
    expect(mocks.close).toHaveBeenCalledOnce();
  });

  it("ignores other notices and rechecks the queue once listening resumes", async () => {
    const stop = startRunner();
    await vi.advanceTimersByTimeAsync(30_000);
    const before = mocks.claim.mock.calls.length;
    const [subscriber] = mocks.subscribers;
    subscriber.onNotification("storage_changes", "{}");
    await flush();
    expect(mocks.claim).toHaveBeenCalledTimes(before);
    subscriber.onListening?.();
    await flush();
    expect(mocks.claim).toHaveBeenCalledTimes(before + 1);
    await stop();
  });

  it("retains a notification between the empty claim and the idle wait", async () => {
    const { promise, resolve: finishHeartbeat } = Promise.withResolvers<void>();
    mocks.heartbeat.mockReturnValueOnce(promise);
    const stop = startRunner();
    await flush();
    expect(mocks.claim).toHaveBeenCalledOnce();
    mocks.wake();
    finishHeartbeat();
    await flush();
    expect(mocks.claim).toHaveBeenCalledTimes(2);
    await stop();
  });

  it("keeps polling without notifications for missed signals and future jobs", async () => {
    const stop = startRunner();
    await vi.advanceTimersByTimeAsync(90_000);
    expect(mocks.claim).toHaveBeenCalledTimes(7);
    await stop();
  });

  it("keeps an active job exclusive and still observes cancellation after a wake", async () => {
    const job: BackgroundJobRecord = makeJob({
      id: "active",
      kind: "media.derivative.generate",
      lockedAt: new Date(),
      lockedBy: "test-worker",
      maxAttempts: 3,
    });
    mocks.claim.mockResolvedValueOnce(job);
    mocks.run.mockImplementation(
      async (_job: unknown, _paths: unknown, context: JobContext) => {
        await new Promise<void>((resolve) =>
          context.signal.addEventListener("abort", () => resolve(), {
            once: true,
          }),
        );
        return { cancelled: true };
      },
    );
    const stop = startRunner();
    await flush();
    expect(mocks.run).toHaveBeenCalledOnce();
    for (let i = 0; i < 100; i++) mocks.wake();
    await flush();
    expect(mocks.claim).toHaveBeenCalledOnce();
    mocks.find.mockResolvedValue({ status: "cancelled" });
    await vi.advanceTimersByTimeAsync(3000);
    expect(mocks.claim.mock.calls.length).toBeGreaterThan(1);
    expect(mocks.succeeded).not.toHaveBeenCalled();
    await stop();
  });

  it("finishes an idle runner on shutdown without waiting 30 seconds", async () => {
    const stop = startRunner();
    await vi.advanceTimersByTimeAsync(30_000);
    const before = mocks.claim.mock.calls.length;
    await stop();
    expect(mocks.claim).toHaveBeenCalledTimes(before);
  });

  it("slows empty move polls and runs a handed-off move at once", async () => {
    const stop = startRunner();
    await vi.advanceTimersByTimeAsync(60_000);
    // 1 s, then 2, 4, 8 and 16 s, then every 30 s.
    expect(movePolls()).toBe(6);
    mocks.subscribers[0].onNotification("staaash_storage_mutation_ready", "");
    await flush();
    expect(movePolls()).toBe(7);
    await stop();
  });

  it("polls again when a move retry falls due", async () => {
    mocks.due.mockImplementation(async () => new Date(Date.now() + 3_000));
    const stop = startRunner();
    await vi.advanceTimersByTimeAsync(60_000);
    // Without the retry this would be 6 polls.
    expect(movePolls()).toBe(21);
    await stop();
  });

  it("runs small archives while a general job is blocked, with one job per lane", async () => {
    const jobs: Record<BackgroundJobLane, string[]> = {
      general: ["large-one", "large-two"],
      "small-archive": ["small-one", "small-two"],
      "small-media": ["thumb-one", "thumb-two"],
      text: [],
      backup: [],
    };
    const active = new Map<string, () => void>();
    mocks.claim.mockImplementation(
      async ({
        lane,
        workerId,
      }: {
        lane: BackgroundJobLane;
        workerId: string;
      }) => {
        const id = jobs[lane].shift();
        return id
          ? { id, kind: "zip.archive.generate", lockedBy: workerId }
          : null;
      },
    );
    mocks.run.mockImplementation(async (job: BackgroundJobRecord) => {
      await new Promise<void>((resolve) => active.set(job.id, resolve));
    });
    const runners = [
      makeRunner(),
      makeRunner("small-archive"),
      makeRunner("small-media"),
    ];
    const running = runners.map((runner) => runner.start());
    await flush();
    expect([...active.keys()]).toEqual(["large-one", "small-one", "thumb-one"]);
    mocks.wakes.forEach((wake) => wake());
    await vi.advanceTimersByTimeAsync(30_000);
    expect(mocks.claim).toHaveBeenCalledTimes(3);
    expect(mocks.renew).toHaveBeenCalledWith(
      expect.objectContaining({ jobId: "large-one", workerId: "test-general" }),
    );
    expect(mocks.renew).toHaveBeenCalledWith(
      expect.objectContaining({
        jobId: "small-one",
        workerId: "test-small-archive",
      }),
    );
    active.get("thumb-one")!();
    await flush();
    expect(active.has("thumb-two")).toBe(true);
    active.get("thumb-two")!();
    active.get("small-one")!();
    await flush();
    expect(active.has("small-two")).toBe(true);
    expect(active.has("large-two")).toBe(false);
    active.get("small-two")!();
    await flush();
    expect(mocks.succeeded).toHaveBeenCalledTimes(4);
    expect(mocks.heartbeat).not.toHaveBeenCalledWith(
      expect.objectContaining({ id: "test-general", status: "idle" }),
    );
    const stopped = runners.map((runner) => runner.stop());
    active.get("large-one")!();
    await vi.advanceTimersByTimeAsync(1000);
    await Promise.all([...running, ...stopped]);
    expect(active.has("large-two")).toBe(false);
    expect(mocks.succeeded).toHaveBeenCalledTimes(4);
  });

  it.each(["small-archive", "small-media"] as const)(
    "does not duplicate maintenance in the %s runner",
    async (lane) => {
      const stop = startRunner(lane);
      await vi.advanceTimersByTimeAsync(61_000);
      expect(mocks.schedule).not.toHaveBeenCalled();
      expect(mocks.recover).not.toHaveBeenCalled();
      expect(
        mocks.claim.mock.calls.every(([options]) => options.lane === lane),
      ).toBe(true);
      await stop();
    },
  );

  it("waits for an in-flight claim on shutdown without starting its job", async () => {
    const { promise, resolve: finishClaim } = Promise.withResolvers<object>();
    mocks.claim.mockReturnValueOnce(promise);
    const runner = makeRunner("small-archive");
    const running = runner.start();
    await flush();
    let stopped = false;
    const stopping = runner.stop().then(() => {
      stopped = true;
    });
    await flush();
    expect(stopped).toBe(false);
    finishClaim({ id: "late-claim", kind: "zip.archive.generate" });
    await Promise.all([running, stopping]);
    expect(mocks.run).not.toHaveBeenCalled();
    expect(stopped).toBe(true);
  });

  it("finishes shutdown when an in-flight claim fails", async () => {
    const { promise, reject: failClaim } = Promise.withResolvers<never>();
    mocks.claim.mockReturnValueOnce(promise);
    const runner = makeRunner("small-archive");
    const running = runner.start();
    await flush();
    const stopping = runner.stop();
    const settled = Promise.all([running, stopping]);
    failClaim(new Error("Database connection closed"));
    await expect(settled).resolves.toEqual([undefined, undefined]);
    expect(mocks.run).not.toHaveBeenCalled();
  });
});

describe("one job that does not finish the normal way", () => {
  beforeEach(() => {
    mocks.claim.mockResolvedValueOnce(
      makeJob({ id: "job-1", kind: "media.derivative.generate" }),
    );
  });

  // A handler that stops early used to leave the job running; the lease then
  // ran out and the job was claimed again every minute, forever.
  it("finishes a job whose handler stops early without a cancellation", async () => {
    mocks.run.mockResolvedValueOnce({ cancelled: true });

    await makeRunner().processNextJob();

    expect(mocks.succeeded).toHaveBeenCalledWith({
      jobId: "job-1",
      workerId: "test-general",
    });
  });

  it("keeps a finished job finished when its next run cannot be scheduled", async () => {
    mocks.scheduleNext.mockRejectedValueOnce(new Error("busy"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);

    await makeRunner().processNextJob();

    expect(mocks.succeeded).toHaveBeenCalled();
    expect(warn.mock.calls.map(([message]) => message)).toEqual([
      "[worker] Failed to schedule the next periodic run.",
    ]);
    warn.mockRestore();
  });

  it("leaves a cancelled job cancelled", async () => {
    mocks.find.mockResolvedValue({ status: "cancelled" });

    await makeRunner().processNextJob();

    expect(mocks.succeeded).not.toHaveBeenCalled();
    expect(mocks.event).toHaveBeenCalledWith(
      expect.objectContaining({ type: "cancel_ack" }),
    );
  });

  it.each(["return", "reject"])(
    "does not mark a timed-out handler as successful after %s",
    async (mode) => {
      mocks.run.mockImplementationOnce(
        (_job: unknown, _paths: unknown, { signal }: JobContext) =>
          new Promise<void>((resolve, reject) =>
            signal.addEventListener(
              "abort",
              () =>
                mode === "return"
                  ? resolve()
                  : reject(new StorageAdmissionCancelledError()),
              { once: true },
            ),
          ),
      );
      const processing = makeRunner().processNextJob();
      await vi.advanceTimersByTimeAsync(60_000);
      await processing;
      expect(mocks.succeeded).not.toHaveBeenCalled();
      expect(mocks.terminal).toHaveBeenCalledWith(
        expect.objectContaining({ jobId: "job-1", errorCode: "timeout" }),
      );
    },
  );
});
