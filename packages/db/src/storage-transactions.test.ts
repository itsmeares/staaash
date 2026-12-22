import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import type { Db } from "./client";
import {
  runStorageTransaction,
  storageSqlState,
  waitForStorageAdmission,
  StorageAdmissionBusyError,
  StorageAdmissionCancelledError,
  StorageTransactionUnavailableError,
} from "./storage-transactions";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** A database whose transactions end the way the test says. */
const clientWith = (execute: (callback: Callback) => Promise<unknown>) =>
  ({ transaction: () => ({ execute }) }) as unknown as Db;
type Callback = (tx: Db) => Promise<unknown>;

describe("storage transaction outcomes", () => {
  it.each([
    "timeout exceeded when trying to connect",
    "Connection terminated due to connection timeout",
  ])("tries again when no connection was free: %s", async (message) => {
    vi.useFakeTimers();
    const execute = vi
      .fn()
      .mockRejectedValueOnce(new Error(message))
      .mockResolvedValue("saved");
    const result = waitForStorageAdmission((deadline) =>
      runStorageTransaction(vi.fn(), { deadline, client: clientWith(execute) }),
    );
    await vi.runAllTimersAsync();
    await expect(result).resolves.toBe("saved");
    expect(execute).toHaveBeenCalledTimes(2);
  });

  it("runs nothing when the time ran out while waiting for a connection", async () => {
    vi.useFakeTimers();
    const deadline = Date.now() + 100;
    const callback = vi.fn();
    const client = clientWith(async (run) => {
      vi.setSystemTime(deadline);
      return run({} as Db);
    });
    await expect(
      runStorageTransaction(callback, { deadline, client }),
    ).rejects.toBeInstanceOf(StorageAdmissionBusyError);
    expect(callback).not.toHaveBeenCalled();
  });

  it("finds PostgreSQL's code inside a wrapped error", () => {
    const code = "55P03";
    expect(storageSqlState({ code })).toBe(code);
    expect(storageSqlState({ cause: { code } })).toBe(code);
    expect(storageSqlState({ code: "EPIPE" })).toBeNull();
    const cycle: { cause?: unknown } = {};
    cycle.cause = cycle;
    expect(storageSqlState(cycle)).toBeNull();
  });

  it.each(["55P03", "40001", "40P01"])(
    "calls storage busy when another change got in the way (%s)",
    async (code) => {
      await expect(
        runStorageTransaction(vi.fn(), {
          client: clientWith(() => Promise.reject({ code })),
        }),
      ).rejects.toBeInstanceOf(StorageAdmissionBusyError);
    },
  );

  it.each([
    { code: "25P04" },
    { code: "57014" },
    { code: "57P01" },
    { code: "ECONNRESET" },
    new Error("Connection terminated unexpectedly"),
    new Error("Client has encountered a connection error and is not queryable"),
  ])("does not repeat work that may have been saved", async (cause) => {
    const execute = vi.fn().mockRejectedValue(cause);
    await expect(
      waitForStorageAdmission((deadline) =>
        runStorageTransaction(vi.fn(), {
          deadline,
          client: clientWith(execute),
        }),
      ),
    ).rejects.toMatchObject({
      code: "STORAGE_TRANSACTION_UNAVAILABLE",
      status: 503,
      cause,
    });
    expect(execute).toHaveBeenCalledOnce();
  });

  it.each([
    { code: "23503" },
    new Error("Connection error while validating upload intent"),
  ])("passes on any other error as it is", async (error) => {
    await expect(
      runStorageTransaction(vi.fn(), {
        client: clientWith(() => Promise.reject(error)),
      }),
    ).rejects.toBe(error);
  });
});

describe("waiting outside storage transactions", () => {
  it("admits one account in order while another account proceeds", async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const entered: string[] = [];
    const first = waitForStorageAdmission(
      async () => {
        entered.push("first");
        await held;
      },
      { ownerUserId: "owner-a" },
    );
    const second = waitForStorageAdmission(
      async () => {
        entered.push("second");
      },
      { ownerUserId: "owner-a" },
    );
    const other = waitForStorageAdmission(
      async () => {
        entered.push("other");
      },
      { ownerUserId: "owner-b" },
    );
    try {
      await other;
      expect(entered).toEqual(["first", "other"]);
    } finally {
      release();
    }
    await Promise.all([first, second]);
    expect(entered).toEqual(["first", "other", "second"]);
  });

  it("does not let a cancelled middle ticket skip an active predecessor", async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const first = waitForStorageAdmission(() => held, {
      ownerUserId: "cancel-owner",
    });
    const controller = new AbortController();
    const cancelledWork = vi.fn();
    const second = waitForStorageAdmission(cancelledWork, {
      ownerUserId: "cancel-owner",
      signal: controller.signal,
    });
    const rejected = expect(second).rejects.toBeInstanceOf(
      StorageAdmissionCancelledError,
    );
    controller.abort();
    await rejected;
    const thirdWork = vi.fn();
    const third = waitForStorageAdmission(thirdWork, {
      ownerUserId: "cancel-owner",
    });
    try {
      await Promise.resolve();
      expect(thirdWork).not.toHaveBeenCalled();
    } finally {
      release();
    }
    await Promise.all([first, third]);
    expect(cancelledWork).not.toHaveBeenCalled();
    expect(thirdWork).toHaveBeenCalledOnce();
  });

  it("bounds the owner queue and starts admission timing after a turn becomes available", async () => {
    vi.useFakeTimers();
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const first = waitForStorageAdmission(() => held, {
      ownerUserId: "timeout-owner",
    });
    const work = vi.fn();
    const queued = expect(
      waitForStorageAdmission(work, { ownerUserId: "timeout-owner" }),
    ).rejects.toBeInstanceOf(StorageAdmissionBusyError);
    await vi.advanceTimersByTimeAsync(30000);
    await queued;
    expect(work).not.toHaveBeenCalled();
    const started = Date.now();
    const next = waitForStorageAdmission(async (deadline) => deadline, {
      ownerUserId: "timeout-owner",
    });
    release();
    await first;
    await expect(next).resolves.toBe(started + 5000);
  });

  it("lets an admitted change commit while a same-account request waits for its lock", async () => {
    vi.useFakeTimers();
    const start = Date.now();
    let locked = false;
    await waitForStorageAdmission(
      async () => {
        locked = true;
      },
      { ownerUserId: "lock-owner" },
    );
    const waiting = waitForStorageAdmission(
      async () => {
        if (locked) throw new StorageAdmissionBusyError();
        return "admitted";
      },
      { ownerUserId: "lock-owner" },
    );
    await vi.advanceTimersByTimeAsync(0);
    const commit = waitForStorageAdmission(
      async () => {
        locked = false;
        return Date.now() - start;
      },
      { ownerUserId: "lock-owner" },
    );
    await vi.advanceTimersByTimeAsync(200);
    await expect(commit).resolves.toBeLessThan(200);
    await vi.runAllTimersAsync();
    await expect(waiting).resolves.toBe("admitted");
  });

  it("releases an owner's turn after an unresolved outcome without retrying it", async () => {
    const error = new StorageTransactionUnavailableError(
      new Error("unknown commit"),
    );
    const operation = vi.fn().mockRejectedValue(error);
    const first = waitForStorageAdmission(operation, {
      ownerUserId: "failure-owner",
    });
    const next = waitForStorageAdmission(async () => "next", {
      ownerUserId: "failure-owner",
    });
    await expect(first).rejects.toBe(error);
    await expect(next).resolves.toBe("next");
    expect(operation).toHaveBeenCalledOnce();
  });

  it("shares the waiting limit between owner queues and contention retries", async () => {
    let release!: () => void;
    const first = waitForStorageAdmission(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
      { ownerUserId: "full-owner" },
    );
    await Promise.resolve();
    const controller = new AbortController();
    const queuedWork = vi.fn();
    const requests = Array.from({ length: 32 }, () =>
      waitForStorageAdmission(queuedWork, {
        ownerUserId: "full-owner",
        signal: controller.signal,
      }).catch((error) => error),
    );
    try {
      await expect(
        waitForStorageAdmission(queuedWork, {
          ownerUserId: "full-owner",
        }),
      ).rejects.toBeInstanceOf(StorageAdmissionBusyError);
      await expect(
        waitForStorageAdmission(async () => {
          throw new StorageAdmissionBusyError();
        }),
      ).rejects.toBeInstanceOf(StorageAdmissionBusyError);
      expect(queuedWork).not.toHaveBeenCalled();
      controller.abort();
      expect(
        (await Promise.all(requests)).every(
          (error) => error instanceof StorageAdmissionCancelledError,
        ),
      ).toBe(true);
    } finally {
      controller.abort();
      release();
    }
    await first;
    await expect(
      waitForStorageAdmission(async () => "saved", {
        ownerUserId: "full-owner",
      }),
    ).resolves.toBe("saved");
  });

  it("lets admitted work queue past a full waiting limit", async () => {
    let release!: () => void;
    const first = waitForStorageAdmission(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
      { ownerUserId: "busy-owner" },
    );
    await Promise.resolve();
    const controller = new AbortController();
    const requests = Array.from({ length: 32 }, () =>
      waitForStorageAdmission(async () => "new", {
        ownerUserId: "busy-owner",
        signal: controller.signal,
      }).catch((error) => error),
    );
    const commit = waitForStorageAdmission(async () => "committed", {
      ownerUserId: "busy-owner",
      admitted: true,
    });
    await expect(
      waitForStorageAdmission(async () => "refused", {
        ownerUserId: "busy-owner",
      }),
    ).rejects.toBeInstanceOf(StorageAdmissionBusyError);
    controller.abort();
    release();
    await first;
    await expect(commit).resolves.toBe("committed");
    await Promise.all(requests);
  });

  it("keeps retrying admitted contention after new work would give up", async () => {
    vi.useFakeTimers();
    const start = Date.now();
    const operation = vi.fn(async () => {
      if (Date.now() - start < 10_000) throw new StorageAdmissionBusyError();
      return "committed";
    });
    const result = waitForStorageAdmission(operation, { admitted: true });
    await vi.runAllTimersAsync();
    await expect(result).resolves.toBe("committed");
  });

  it("retries known rollbacks with one deadline", async () => {
    vi.useFakeTimers();
    const operation = vi
      .fn()
      .mockRejectedValueOnce(new StorageAdmissionBusyError())
      .mockResolvedValue("saved");
    const result = waitForStorageAdmission(operation);
    await vi.runAllTimersAsync();
    await expect(result).resolves.toBe("saved");
    expect(operation).toHaveBeenCalledTimes(2);
    expect(operation.mock.calls[0][0]).toBe(operation.mock.calls[1][0]);
  });
  it("stops persistent contention within the admission deadline", async () => {
    vi.useFakeTimers();
    const start = Date.now();
    const operation = vi
      .fn()
      .mockRejectedValue(new StorageAdmissionBusyError());
    const result = expect(
      waitForStorageAdmission(operation),
    ).rejects.toBeInstanceOf(StorageAdmissionBusyError);
    await vi.runAllTimersAsync();
    await result;
    expect(Date.now() - start).toBe(5000);
    expect(operation.mock.calls.length).toBeLessThan(20);
  });
  it("cancels backoff without starting another transaction", async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const operation = vi
      .fn()
      .mockRejectedValue(new StorageAdmissionBusyError());
    const result = expect(
      waitForStorageAdmission(operation, { signal: controller.signal }),
    ).rejects.toBeInstanceOf(StorageAdmissionCancelledError);
    await vi.advanceTimersByTimeAsync(1);
    controller.abort();
    await result;
    expect(operation).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });
  it("does not retry an unresolved outcome", async () => {
    const error = new StorageTransactionUnavailableError(
      new Error("commit unknown"),
    );
    const operation = vi.fn().mockRejectedValue(error);
    await expect(waitForStorageAdmission(operation)).rejects.toBe(error);
    expect(operation).toHaveBeenCalledOnce();
  });
  it("bounds waiting requests and releases slots on cancellation", async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const operation = vi
      .fn()
      .mockRejectedValue(new StorageAdmissionBusyError());
    const requests = Array.from({ length: 32 }, () =>
      waitForStorageAdmission(operation, { signal: controller.signal }).catch(
        (error) => error,
      ),
    );
    await vi.advanceTimersByTimeAsync(1);
    const excess = vi.fn().mockRejectedValue(new StorageAdmissionBusyError());
    await expect(waitForStorageAdmission(excess)).rejects.toBeInstanceOf(
      StorageAdmissionBusyError,
    );
    expect(excess).toHaveBeenCalledOnce();
    controller.abort();
    expect(
      (await Promise.all(requests)).every(
        (error) => error instanceof StorageAdmissionCancelledError,
      ),
    ).toBe(true);
    const next = vi
      .fn()
      .mockRejectedValueOnce(new StorageAdmissionBusyError())
      .mockResolvedValue("saved");
    const result = waitForStorageAdmission(next);
    await vi.runAllTimersAsync();
    await expect(result).resolves.toBe("saved");
  });
});
