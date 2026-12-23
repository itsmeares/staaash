import { beforeEach, expect, it, vi } from "vite-plus/test";

const restore = vi.hoisted(() => ({
  now: null as object | null,
  afterReading: () => {},
  whileChecking: async () => {},
}));

vi.mock("@staaash/db/restores", () => ({
  readRestore: async () => {
    const { now } = restore;
    restore.afterReading();
    return now;
  },
}));
vi.mock("@staaash/db/reconciliation", () => ({
  verifyCommittedStorageUsage: () => restore.whileChecking(),
}));
vi.mock("@staaash/db/storage-mutation-executor", () => ({
  assertStorageFilesystemSupported: async () => null,
}));
vi.mock("@/server/files/storage-layout", () => ({
  keepWindowsUnsafeNames: () => {},
}));
vi.mock("@/server/settings", () => ({
  forgetAuthSecret: () => {},
  getAuthSecret: async () => "secret",
}));
vi.mock("@/server/storage", () => ({ getStorageRoot: () => "/" }));

import { closeForRestore, isRestoring } from "./startup";

beforeEach(() => {
  restore.now = {};
  restore.afterReading = () => {};
  restore.whileChecking = async () => {};
  closeForRestore();
});

it("opens the drive when the restore is done", async () => {
  expect(await isRestoring()).toBe(true);
  restore.now = null;
  expect(await isRestoring()).toBe(false);
});

it("stays closed when the next restore starts while it opens", async () => {
  restore.now = null;
  restore.whileChecking = async () => {
    restore.now = {};
    closeForRestore();
  };
  expect(await isRestoring()).toBe(true);
  expect(await isRestoring()).toBe(true);
});

it("stays closed when the next restore starts right after it looked", async () => {
  restore.now = null;
  restore.afterReading = () => {
    restore.afterReading = () => {};
    restore.now = {};
    closeForRestore();
  };
  expect(await isRestoring()).toBe(true);
  expect(await isRestoring()).toBe(true);
});
