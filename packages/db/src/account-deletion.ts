import type { Prisma } from "./client";
import { ACCOUNT_DELETE_JOB_KIND, ensureBackgroundJobScheduled } from "./jobs";

/**
 * Why an account delete stopped before removing anything, so the owner can
 * choose. Unknown files are bytes in the person's folders that the database
 * does not list; review means one of their changes waits on the review page.
 */
export type AccountDeleteStop =
  | { reason: "unknown_files"; files: number }
  | { reason: "review"; mutationId: string };

export const readAccountDeleteStop = (
  value: unknown,
): AccountDeleteStop | null => {
  const stop = value as Partial<AccountDeleteStop> | null;
  if (stop?.reason === "unknown_files" && typeof stop.files === "number") {
    return { reason: "unknown_files", files: stop.files };
  }
  if (stop?.reason === "review" && typeof stop.mutationId === "string") {
    return { reason: "review", mutationId: stop.mutationId };
  }
  return null;
};

export const accountDeleteDedupeKey = (userId: string) =>
  `${ACCOUNT_DELETE_JOB_KIND}:${userId}`;

/** Queues the worker job that removes an account's bytes and rows. */
export const enqueueAccountDelete = ({
  userId,
  includeUnknown = false,
  transaction,
}: {
  userId: string;
  /** The owner chose to delete files the database does not list. */
  includeUnknown?: boolean;
  transaction?: Prisma.TransactionClient;
}) =>
  ensureBackgroundJobScheduled({
    kind: ACCOUNT_DELETE_JOB_KIND,
    runAt: new Date(),
    payloadJson: { userId, includeUnknown },
    dedupeKey: accountDeleteDedupeKey(userId),
    maxAttempts: 10,
    transaction,
  });
