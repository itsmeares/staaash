import type { BackgroundJobRecord } from "@staaash/db/jobs";

/** A job a worker has just started. */
export const makeJob = (
  values: Partial<BackgroundJobRecord>,
): BackgroundJobRecord => {
  const now = new Date();
  return {
    id: "job-1",
    kind: "staging.cleanup",
    queueName: "default",
    priority: 0,
    status: "running",
    payloadJson: {},
    progressJson: {},
    dedupeKey: null,
    runAt: now,
    lockedAt: null,
    lockedBy: null,
    leaseExpiresAt: null,
    timeoutAt: null,
    startedAt: now,
    completedAt: null,
    cancelledAt: null,
    cancelledByUserId: null,
    attemptCount: 1,
    maxAttempts: 5,
    lastError: null,
    errorCode: null,
    createdAt: now,
    updatedAt: now,
    ...values,
  };
};
