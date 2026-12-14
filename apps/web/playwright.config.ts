import path from "node:path";

import { defineConfig } from "@playwright/test";

export default defineConfig({
  reporter: process.env.CI ? [["dot"], ["json"]] : undefined,
  testDir: path.resolve(import.meta.dirname, "e2e"),
  outputDir: path.join(
    process.env.STAAASH_TEST_RESULTS ??
      path.resolve(import.meta.dirname, "test-results"),
    "e2e",
  ),
  testIgnore: ["visual/**"],
  timeout: 60_000,
  // A write may wait up to 5 s to get into storage, then the worker picks it
  // up within 1 s and the page polls every 2 s. Playwright's 5 s default sits
  // inside that window, so checks after a write failed on busy CI runners.
  expect: { timeout: 15_000 },
  fullyParallel: false,
  // The e2e seed creates one owner and one member per worker, from the
  // same setting.
  workers: Number(process.env.STAAASH_E2E_WORKERS ?? 1),
  retries: process.env.CI ? 2 : 0,
  failOnFlakyTests: Boolean(process.env.CI),
  use: {
    baseURL: process.env.STAAASH_E2E_BASE_URL,
    trace: "retain-on-failure",
  },
});
