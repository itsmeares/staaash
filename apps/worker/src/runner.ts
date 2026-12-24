import { setTimeout as delay } from "node:timers/promises";

import {
  BACKGROUND_JOB_LEASE_MS,
  BACKGROUND_JOB_STATE_CHANGED_CHANNEL,
  claimDueBackgroundJob,
  findBackgroundJobById,
  heartbeatWorkerInstance,
  markBackgroundJobFailed,
  markBackgroundJobSucceeded,
  markBackgroundJobTerminal,
  recordBackgroundJobEvent,
  renewBackgroundJobLease,
  type BackgroundJobRecord,
  type BackgroundJobLane,
} from "@staaash/db/jobs";
import { listenForNotifications } from "@staaash/db/notifications";
import {
  STORAGE_MUTATION_READY_CHANNEL,
  nextStorageMutationDueAt,
} from "@staaash/db/storage-mutations";
import {
  failRestoreReconciliationRun,
  markRestoreReconciliationRunQueued,
} from "@staaash/db/reconciliation";
import { StorageAdmissionCancelledError } from "@staaash/db/storage-transactions";

import { areFilesThere } from "./files-folder.js";
import type { WorkerStoragePaths } from "./storage-maintenance.js";
import {
  getJobRegistryEntry,
  scheduleNextPeriodicRun,
  schedulePeriodicJobs,
} from "./job-registry.js";
import { TerminalJobError, getErrorMessage } from "./job-context.js";
import { recoverStorageMutations } from "./handlers/storage-mutation-recovery.js";

const MIN_IDLE_DELAY_MS = 1_000;
const MAX_IDLE_DELAY_MS = 30_000;
const SCHEDULER_TICK_MS = 60_000;
// Each lane waits for its batch before polling again, so a long Empty trash
// gets its own lane instead of holding up moves.
const STORAGE_MUTATION_LANES = [
  { kind: "batch_move", leaseOwner: "storage-move", concurrency: 5 },
  { kind: "clear_trash", leaseOwner: "storage-trash", concurrency: 1 },
] as const;

const isAbortError = (error: unknown) =>
  error instanceof StorageAdmissionCancelledError ||
  (error instanceof Error &&
    (error.name === "AbortError" || error.message.includes("aborted")));

export class WorkerRunner {
  private stopping = false;
  private idleDelayMs = MIN_IDLE_DELAY_MS;
  private activeJobController: AbortController | null = null;
  private processing: Promise<boolean> | null = null;
  private storageMutationLoops: Promise<void>[] = [];
  private schedulerTimer: NodeJS.Timeout | null = null;
  private idleWait = new AbortController();
  private stopListening = () => {};
  private storageWaits = new Set<AbortController>();

  constructor(
    private readonly options: {
      workerId: string;
      storagePaths: WorkerStoragePaths;
      leaseMs?: number;
      lane?: BackgroundJobLane;
    },
  ) {}

  async start() {
    if (!this.options.lane || this.options.lane === "general") {
      this.storageMutationLoops = STORAGE_MUTATION_LANES.map((lane) =>
        this.runStorageMutationLoop(lane),
      );
      this.schedulerTimer = setInterval(() => {
        void schedulePeriodicJobs().catch((error) => {
          console.warn("[worker] Failed to schedule periodic jobs.", {
            error: getErrorMessage(error),
          });
        });
      }, SCHEDULER_TICK_MS);
    }

    if (!this.stopping) {
      this.stopListening = listenForNotifications({
        onNotification: (channel) => {
          if (channel === BACKGROUND_JOB_STATE_CHANGED_CHANNEL) {
            this.idleWait.abort();
          }
          if (channel === STORAGE_MUTATION_READY_CHANNEL) this.wakeStorage();
        },
        // Work queued while the connection was down woke nobody.
        onListening: () => {
          this.idleWait.abort();
          this.wakeStorage();
        },
      });
    }

    while (!this.stopping) {
      // Arm before querying so a notification between the last claim and sleep is retained.
      this.idleWait = new AbortController();
      try {
        const processed = await this.drainDueJobs();
        this.idleDelayMs = processed
          ? MIN_IDLE_DELAY_MS
          : Math.min(this.idleDelayMs * 2, MAX_IDLE_DELAY_MS);
      } catch (error) {
        console.error("[worker] Poll loop failed.", {
          error: getErrorMessage(error),
        });
      }

      if (!this.stopping) {
        await heartbeatWorkerInstance({
          id: this.options.workerId,
          status: "idle",
          currentJobId: null,
        }).catch(() => undefined);
        await delay(this.idleDelayMs, undefined, {
          signal: this.idleWait.signal,
        }).catch((error: unknown) => {
          if (!isAbortError(error)) throw error;
        });
      }
    }

    await Promise.all(this.storageMutationLoops);
  }

  async stop(timeoutMs = 25_000) {
    this.stopping = true;
    this.idleWait.abort();
    this.wakeStorage();
    this.stopListening();
    if (this.schedulerTimer) clearInterval(this.schedulerTimer);
    this.activeJobController?.abort();

    const active = [this.processing, ...this.storageMutationLoops].filter(
      (value) => value !== null,
    );
    if (active.length === 0) return;

    await Promise.race([
      Promise.allSettled(active).then(() => undefined),
      delay(timeoutMs, undefined, { ref: false }).then(() => undefined),
    ]);
  }

  private wakeStorage() {
    for (const wait of this.storageWaits) wait.abort();
  }

  private async runStorageMutationLoop({
    kind,
    leaseOwner,
    concurrency,
  }: (typeof STORAGE_MUTATION_LANES)[number]) {
    let idleDelayMs = MIN_IDLE_DELAY_MS;
    while (!this.stopping) {
      // Armed before polling so a hand-off during the poll is not missed.
      const wait = new AbortController();
      this.storageWaits.add(wait);
      let waitMs: number;
      try {
        const recovered =
          (await areFilesThere(this.options.storagePaths.filesRoot)) &&
          (await recoverStorageMutations({
            storagePaths: this.options.storagePaths,
            leaseOwner: `${leaseOwner}:${this.options.workerId}`,
            kinds: [kind],
            take: concurrency,
            concurrency,
          }));
        idleDelayMs = recovered
          ? MIN_IDLE_DELAY_MS
          : Math.min(idleDelayMs * 2, MAX_IDLE_DELAY_MS);
        const dueAt = recovered ? null : await nextStorageMutationDueAt([kind]);
        // A retry or an expired lease wakes nobody, so never sleep past it.
        waitMs = dueAt
          ? Math.max(
              MIN_IDLE_DELAY_MS,
              Math.min(idleDelayMs, dueAt.getTime() - Date.now()),
            )
          : idleDelayMs;
      } catch (error) {
        console.warn("[worker] Storage operation poll failed.", {
          kind,
          error: getErrorMessage(error),
        });
        idleDelayMs = Math.min(idleDelayMs * 2, MAX_IDLE_DELAY_MS);
        waitMs = idleDelayMs;
      }

      if (!this.stopping) {
        await delay(waitMs, undefined, { signal: wait.signal }).catch(
          (error: unknown) => {
            if (!isAbortError(error)) throw error;
          },
        );
      }
      this.storageWaits.delete(wait);
    }
  }

  async drainDueJobs() {
    let processed = false;

    while (!this.stopping) {
      this.processing = this.processNextJob();
      let didProcess: boolean;
      try {
        didProcess = await this.processing;
      } finally {
        this.processing = null;
      }
      if (!didProcess) return processed;
      processed = true;
    }

    return processed;
  }

  async processNextJob(): Promise<boolean> {
    if (!(await areFilesThere(this.options.storagePaths.filesRoot)))
      return false;
    const job = await claimDueBackgroundJob({
      workerId: this.options.workerId,
      lane: this.options.lane,
      leaseMs: this.options.leaseMs ?? BACKGROUND_JOB_LEASE_MS,
    });

    // A claim completed during shutdown is left leased for restart recovery.
    if (!job || this.stopping) return false;

    const controller = new AbortController();
    this.activeJobController = controller;

    try {
      await this.runClaimedJob(job, controller);
    } finally {
      this.activeJobController = null;
      await heartbeatWorkerInstance({
        id: this.options.workerId,
        status: "idle",
        currentJobId: null,
      }).catch(() => undefined);
    }

    return true;
  }

  private async runClaimedJob(
    job: BackgroundJobRecord,
    controller: AbortController,
  ) {
    const entry = getJobRegistryEntry(job.kind);

    if (!entry) {
      await markBackgroundJobTerminal({
        jobId: job.id,
        workerId: this.options.workerId,
        errorCode: "unsupported_kind",
        errorMessage: `Unsupported job kind: ${job.kind}`,
      });
      return;
    }

    const leaseMs = this.options.leaseMs ?? BACKGROUND_JOB_LEASE_MS;
    const leaseTimer = setInterval(
      () => {
        void renewBackgroundJobLease({
          jobId: job.id,
          workerId: this.options.workerId,
          leaseMs,
        }).catch((error) => {
          console.warn("[worker] Failed to renew job lease.", {
            jobId: job.id,
            kind: job.kind,
            error: getErrorMessage(error),
          });
        });
      },
      Math.max(1000, Math.floor(leaseMs / 2)),
    );

    const timeoutTimer = setTimeout(() => {
      controller.abort();
    }, entry.timeoutMs);

    const cancelTimer = entry.cancellable
      ? setInterval(() => {
          void findBackgroundJobById({ jobId: job.id })
            .then((current) => {
              if (current?.status === "cancelled") controller.abort();
            })
            .catch(() => undefined);
        }, 3000)
      : null;

    const context = {
      signal: controller.signal,
      workerId: this.options.workerId,
      storagePaths: this.options.storagePaths,
      emitEvent: (type: string, message?: string, metadataJson = {}) =>
        recordBackgroundJobEvent({
          jobId: job.id,
          type,
          message: message ?? null,
          metadataJson,
          workerId: this.options.workerId,
        }).then(() => undefined),
      updateProgress: (progressJson: Record<string, unknown>) =>
        renewBackgroundJobLease({
          jobId: job.id,
          workerId: this.options.workerId,
          leaseMs,
          progressJson,
        }).then(() => undefined),
    };

    try {
      entry.parsePayload(job.payloadJson);
      await context.emitEvent("started", "Job handler started.");
      await entry.run(job, this.options.storagePaths, context);
      await this.finishJob(job, controller.signal);
    } catch (error) {
      if (!this.stopping) await this.handleJobError(job, error);
    } finally {
      clearInterval(leaseTimer);
      if (cancelTimer) clearInterval(cancelTimer);
      clearTimeout(timeoutTimer);
    }
  }

  private async finishJob(job: BackgroundJobRecord, signal: AbortSignal) {
    const current = await findBackgroundJobById({ jobId: job.id });

    // Only the stored status says a job was cancelled. A handler that stops
    // early for its own reasons is finished; leaving the job running would
    // hand it back out when the lease runs out, forever.
    if (current?.status === "cancelled") {
      await recordBackgroundJobEvent({
        jobId: job.id,
        type: "cancel_ack",
        message: "Worker observed cancellation.",
        workerId: this.options.workerId,
      });
      return;
    }

    if (this.stopping) return;
    signal.throwIfAborted();

    await markBackgroundJobSucceeded({
      jobId: job.id,
      workerId: this.options.workerId,
    });
    await scheduleNextPeriodicRun(job.kind as never);
  }

  private async handleJobError(job: BackgroundJobRecord, error: unknown) {
    const errorMessage = getErrorMessage(error);
    const current = await findBackgroundJobById({ jobId: job.id }).catch(
      () => null,
    );

    if (current?.status === "cancelled") {
      await recordBackgroundJobEvent({
        jobId: job.id,
        type: "cancel_ack",
        message: "Worker stopped after cancellation.",
        workerId: this.options.workerId,
      });
      return;
    }

    const terminal = error instanceof TerminalJobError || isAbortError(error);
    const updatedJob = terminal
      ? await markBackgroundJobTerminal({
          jobId: job.id,
          workerId: this.options.workerId,
          errorCode: error instanceof TerminalJobError ? error.code : "timeout",
          errorMessage,
        })
      : await markBackgroundJobFailed({
          jobId: job.id,
          workerId: this.options.workerId,
          errorMessage,
        });

    if (job.kind === "restore.reconcile" && updatedJob) {
      if (updatedJob.status === "queued") {
        await markRestoreReconciliationRunQueued({
          backgroundJobId: job.id,
          errorMessage,
        });
      } else if (
        updatedJob.status === "dead" ||
        updatedJob.status === "failed"
      ) {
        await failRestoreReconciliationRun({
          backgroundJobId: job.id,
          errorMessage,
        });
      }
    }

    if (updatedJob?.status === "dead") {
      console.error("[worker] Background job dead-lettered after retries.", {
        jobId: job.id,
        kind: job.kind,
        error: errorMessage,
      });
    } else {
      console.warn("[worker] Background job failed.", {
        jobId: job.id,
        kind: job.kind,
        status: updatedJob?.status,
        error: errorMessage,
      });
    }

    if (updatedJob?.status === "dead" || updatedJob?.status === "failed") {
      await scheduleNextPeriodicRun(job.kind as never).catch(
        (scheduleError) => {
          console.warn("[worker] Failed to schedule the next periodic run.", {
            jobId: job.id,
            kind: job.kind,
            error: getErrorMessage(scheduleError),
          });
        },
      );
    }
  }
}
