import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({
  areMigrationsApplied: vi.fn(),
  readInstance: vi.fn(),
  writeHeartbeat: vi.fn(),
}));

vi.mock("@staaash/db/health", () => ({
  areMigrationsApplied: mocks.areMigrationsApplied,
}));
vi.mock("@staaash/db/client", async (load) => {
  const client = await load<typeof import("@staaash/db/client")>();
  const { fakePool } = await import("@staaash/db/fake-pool");
  const db = client.createDb(fakePool({ Instance: mocks.readInstance }));
  return { ...client, getDb: () => db };
});
vi.mock("./storage-maintenance.js", () => ({
  writeHeartbeat: mocks.writeHeartbeat,
}));

import {
  waitForMigrations,
  waitForStorageProtocolReady,
} from "./startup-readiness.js";

describe("worker startup readiness", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("recovers from a transient readiness query failure", async () => {
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    mocks.readInstance
      .mockRejectedValueOnce(new Error("database unavailable"))
      .mockResolvedValueOnce([{ storageProtocolVersion: 2 }]);

    await waitForStorageProtocolReady({
      heartbeatPath: "heartbeat.json",
      retryDelayMs: 0,
    });

    expect(warning).toHaveBeenCalledWith(
      "[worker] Storage readiness probe failed; retrying.",
      { error: "database unavailable" },
    );
    warning.mockRestore();
  });

  it("writes heartbeat and backs off while storage stays unready", async () => {
    mocks.readInstance
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ storageProtocolVersion: 2 }]);

    await waitForStorageProtocolReady({
      heartbeatPath: "heartbeat.json",
      retryDelayMs: 0,
    });

    expect(mocks.writeHeartbeat).toHaveBeenCalledWith("heartbeat.json");
  });

  it("never starts work on a drive from before 1.0, and says why", async () => {
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    mocks.readInstance
      .mockResolvedValueOnce([{ storageProtocolVersion: 1 }])
      .mockResolvedValueOnce([{ storageProtocolVersion: 2 }]);

    await waitForStorageProtocolReady({
      heartbeatPath: "heartbeat.json",
      retryDelayMs: 0,
    });

    expect(warning).toHaveBeenCalledWith(
      "[worker] Storage readiness probe failed; retrying.",
      { error: expect.stringContaining("before Staaash 1.0") },
    );
    warning.mockRestore();
  });

  it("waits for migrations that have not started or not finished", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    mocks.areMigrationsApplied
      .mockRejectedValueOnce(
        new Error('relation "_prisma_migrations" does not exist'),
      )
      .mockRejectedValueOnce(
        new Error('relation "_prisma_migrations" does not exist'),
      )
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(true);

    await waitForMigrations({
      heartbeatPath: "heartbeat.json",
      retryDelayMs: 0,
    });

    expect(mocks.areMigrationsApplied).toHaveBeenCalledTimes(4);
    expect(mocks.writeHeartbeat).toHaveBeenCalledTimes(3);
    expect(info.mock.calls).toEqual([
      [
        "[worker] Waiting for database migrations.",
        { reason: 'relation "_prisma_migrations" does not exist' },
      ],
      [
        "[worker] Waiting for database migrations.",
        { reason: "Migrations are still running." },
      ],
      ["[worker] Database migrations done."],
    ]);
    info.mockRestore();
  });

  it("starts at once when the migrations are already done", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    mocks.areMigrationsApplied.mockResolvedValueOnce(true);

    await waitForMigrations({
      heartbeatPath: "heartbeat.json",
      retryDelayMs: 0,
    });

    expect(mocks.writeHeartbeat).not.toHaveBeenCalled();
    expect(info).not.toHaveBeenCalled();
    info.mockRestore();
  });
});
