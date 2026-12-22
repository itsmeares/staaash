import { type Db, getStorageDb, sql } from "./client";

const TRANSACTION_MS = 5_000;
const ADMISSION_MS = 5_000;
const MAX_WAITING_REQUESTS = 32;
const OWNER_QUEUE_MS = 30_000;
// Accepted work outlasts a busy moment instead of being shed with new work.
// Fenced journal steps are also bounded by their lease.
const ADMITTED_MS = 60_000;
let waitingRequests = 0;
const ownerTails = new Map<string, Promise<void>>();

export class StorageAdmissionBusyError extends Error {
  readonly code = "STORAGE_ADMISSION_BUSY";
  readonly status = 503;
  constructor() {
    super("Storage is busy. Try again shortly.");
  }
}

export class StorageAdmissionCancelledError extends Error {
  readonly code = "UPLOAD_CANCELLED";
  readonly status = 499;
  constructor() {
    super("Upload cancelled before saving.");
  }
}

export class StorageTransactionUnavailableError extends Error {
  readonly code = "STORAGE_TRANSACTION_UNAVAILABLE";
  readonly status = 503;
  constructor(cause: unknown) {
    super("Storage could not finish this transaction. Try again shortly.", {
      cause,
    });
  }
}

// Node reports broken connections under names like EPIPE, so the length alone
// does not make a code PostgreSQL's.
const SQL_STATE = /^(?:\d[0-9A-Z]|F0|HV|P0|XX)[0-9A-Z]{3}$/;

/** PostgreSQL's code for an error, also when another error wraps it. */
export const storageSqlState = (error: unknown): string | null => {
  let at = error as { code?: unknown; cause?: unknown } | null | undefined;
  for (let depth = 0; at && depth < 5; depth++) {
    if (typeof at.code === "string" && SQL_STATE.test(at.code)) return at.code;
    at = at.cause as typeof at;
  }
  return null;
};

export const assertStorageAdmissionActive = (signal?: AbortSignal) => {
  if (signal?.aborted) throw new StorageAdmissionCancelledError();
};

export type StorageTransactionOptions = {
  deadline?: number;
  signal?: AbortSignal;
  client?: Pick<Db, "transaction">;
};

const messageOf = (error: unknown) =>
  error instanceof Error ? error.message : "";

// No connection came free, or none could be made, in time. Nothing ran yet.
const START_REFUSED = new Set([
  "timeout exceeded when trying to connect",
  "Connection terminated due to connection timeout",
]);

// node-postgres has no codes for these.
const CONNECTION_LOST = new Set([
  "Connection terminated",
  "Connection terminated unexpectedly",
  "Client has encountered a connection error and is not queryable",
]);

const isStorageTransactionUnavailable = (error: unknown, code: string | null) =>
  // A statement or the transaction took too long, or the server stopped.
  /^(?:57014|25P04|57P0\d|08\w{3})$/.test(code ?? "") ||
  CONNECTION_LOST.has(messageOf(error)) ||
  ["ECONNRESET", "EPIPE"].includes(
    (error as { code?: string } | null)?.code ?? "",
  );

const classifyStorageTransactionError = (error: unknown) => {
  const code = storageSqlState(error);
  // Retry only a proven rollback or refusal before the callback can run.
  if (
    new Set<string | null>(["55P03", "40001", "40P01"]).has(code) ||
    START_REFUSED.has(messageOf(error))
  ) {
    return new StorageAdmissionBusyError();
  }
  if (isStorageTransactionUnavailable(error, code)) {
    return new StorageTransactionUnavailableError(error);
  }
  return error;
};

export const runStorageTransaction = async <T>(
  callback: (tx: Db) => Promise<T>,
  { deadline, signal, client = getStorageDb() }: StorageTransactionOptions = {},
): Promise<T> => {
  assertStorageAdmissionActive(signal);
  const remaining =
    deadline === undefined ? TRANSACTION_MS : deadline - Date.now();
  if (remaining <= 0) throw new StorageAdmissionBusyError();
  try {
    return await client.transaction().execute(async (tx) => {
      assertStorageAdmissionActive(signal);
      if (deadline !== undefined && Date.now() >= deadline)
        throw new StorageAdmissionBusyError();
      // Admission limits waiting; admitted work keeps its own five-second limit.
      // PostgreSQL bounds the whole transaction, including gaps between queries.
      // Its session-ending timeout is a failure, never an admission retry.
      const transactionMs = TRANSACTION_MS - 200;
      const statementMs = Math.max(1, transactionMs - 200);
      await sql`SELECT
        set_config('transaction_timeout', ${`${transactionMs}ms`}, true),
        set_config('statement_timeout', ${`${statementMs}ms`}, true),
        set_config('lock_timeout', ${`${Math.min(100, statementMs)}ms`}, true)`.execute(
        tx,
      );
      const result = await callback(tx);
      assertStorageAdmissionActive(signal);
      return result;
    });
  } catch (error) {
    throw classifyStorageTransactionError(error);
  }
};

const waitForAdmissionRetry = (milliseconds: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    const finish = () => {
      signal?.removeEventListener("abort", abort);
      resolve();
    };
    const timer = setTimeout(finish, milliseconds);
    const abort = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      reject(new StorageAdmissionCancelledError());
    };
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) abort();
  });

// Only new work counts against the waiting limit: refusing it costs nothing.
const createAdmissionWaiter = (admitted: boolean) => {
  let waiting = false;
  return {
    acquire() {
      if (waiting || admitted) return;
      if (waitingRequests >= MAX_WAITING_REQUESTS)
        throw new StorageAdmissionBusyError();
      waitingRequests++;
      waiting = true;
    },
    release() {
      if (waiting) waitingRequests--;
      waiting = false;
    },
  };
};

const waitForOwnerTurn = (
  prior: Promise<void>,
  waitMs: number,
  signal?: AbortSignal,
) =>
  new Promise<void>((resolve, reject) => {
    const finish = (error?: Error) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      if (error) reject(error);
      else resolve();
    };
    const timer = setTimeout(
      () => finish(new StorageAdmissionBusyError()),
      waitMs,
    );
    const abort = () => finish(new StorageAdmissionCancelledError());
    signal?.addEventListener("abort", abort, { once: true });
    void prior.then(() => finish());
    if (signal?.aborted) abort();
  });

const acquireOwnerTurn = async (
  ownerUserId: string,
  admitted: boolean,
  signal?: AbortSignal,
) => {
  const prior = ownerTails.get(ownerUserId);
  const waiter = createAdmissionWaiter(admitted);
  if (prior) waiter.acquire();
  let complete!: () => void;
  const completion = new Promise<void>((resolve) => {
    complete = resolve;
  });
  // A cancelled ticket still waits for its predecessor before releasing its successor.
  const tail = prior ? prior.then(() => completion) : completion;
  ownerTails.set(ownerUserId, tail);
  void tail.then(() => {
    if (ownerTails.get(ownerUserId) === tail) ownerTails.delete(ownerUserId);
  });
  try {
    if (prior)
      await waitForOwnerTurn(
        prior,
        admitted ? ADMITTED_MS : OWNER_QUEUE_MS,
        signal,
      );
    assertStorageAdmissionActive(signal);
    return complete;
  } catch (error) {
    complete();
    throw error;
  } finally {
    waiter.release();
  }
};

/**
 * Runs `operation` once storage lets it in, retrying proven contention.
 * New work (the default) is refused as busy when too many requests wait or
 * its short window runs out: nothing has changed yet, so the caller can
 * simply try again. `admitted` work continues something already accepted,
 * such as a journal step after files moved, where a refusal would turn a busy
 * moment into a recovery. It skips the waiting limit and waits longer.
 */
export const waitForStorageAdmission = async <T>(
  operation: (deadline: number) => Promise<T>,
  {
    signal,
    ownerUserId,
    admitted = false,
    retryable = (error: unknown) => error instanceof StorageAdmissionBusyError,
  }: {
    signal?: AbortSignal;
    ownerUserId?: string;
    admitted?: boolean;
    retryable?: (error: unknown) => boolean;
  } = {},
): Promise<T> => {
  let deadline: number | undefined;
  for (let attempt = 0; ; attempt++) {
    assertStorageAdmissionActive(signal);
    // The turn covers one attempt, not the backoff: an admitted change of the
    // same account must be able to commit while this request waits for it.
    const releaseOwner = ownerUserId
      ? await acquireOwnerTurn(ownerUserId, admitted, signal)
      : undefined;
    deadline ??= Date.now() + (admitted ? ADMITTED_MS : ADMISSION_MS);
    let failure: unknown;
    try {
      return await operation(deadline);
    } catch (error) {
      failure = error;
    } finally {
      releaseOwner?.();
    }
    if (!retryable(failure)) throw failure;
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw failure;
    const waiter = createAdmissionWaiter(admitted);
    waiter.acquire();
    try {
      await waitForAdmissionRetry(
        Math.min(
          remaining,
          50 * 2 ** Math.min(attempt, 3) + Math.random() * 50,
        ),
        signal,
      );
    } finally {
      waiter.release();
    }
    if (Date.now() >= deadline) throw failure;
  }
};
