import { createServer } from "node:net";
import { availableParallelism, loadavg } from "node:os";
import path from "node:path";
import { defineConfig } from "@playwright/test";

/** A free local port, for a preview server. */
export const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        reject(new Error("Could not choose a preview port."));
        return;
      }
      server.close((error) => (error ? reject(error) : resolve(address.port)));
    });
  });
const port = (process.env.STAAASH_UI_TEST_PORT ??= String(await freePort()));
// CI has the computer to itself. At home other work runs too, so a busy one
// gets fewer browsers, but never one at a time.
const freeCores = Math.floor(availableParallelism() - loadavg()[0]!);
const workers = process.env.CI ? 4 : Math.max(2, Math.min(4, freeCores));
const baseURL = `http://127.0.0.1:${port}`;
export default defineConfig({
  testDir: "ui-tests",
  outputDir: path.resolve("test-results/ui", port),
  // Every browser gets its own sample drive, so tests never meet.
  fullyParallel: true,
  workers,
  // The longest test took 27 s next to others on a busy computer.
  timeout: 60_000,
  // Playwright's 5 s default failed at random when the computer was busy.
  expect: { timeout: 15_000 },
  use: { baseURL, trace: "retain-on-failure" },
  globalTeardown: "./ui-tests/remove-build.ts",
  // The built app, as people run it. The dev server sends each module on its
  // own, which took every test's fresh browser seconds per page.
  webServer: {
    command: `pnpm ui:built --host 127.0.0.1 --port ${port} --strictPort`,
    timeout: 120_000,
    url: `${baseURL}/__ui`,
    reuseExistingServer: false,
    env: {
      DATABASE_URL: "postgresql://unused:unused@127.0.0.1:1/no_database",
      AUTH_SECRET: "",
      UPLOAD_LOCATION: "/path-that-must-not-be-used",
    },
  },
});
