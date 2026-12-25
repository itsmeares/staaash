import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { checkForUpdatesNow } from "@/lib/update-check-client";

const updateState = { currentVersion: "2.1.0", status: "up-to-date" };

const job = (status: string, lastError: string | null = null) =>
  Response.json({ job: { id: "job-1", status, lastError }, updateState });

const serve = (...replies: Response[]) => {
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ jobId: "job-1" }));
  for (const reply of replies) fetch.mockResolvedValueOnce(reply);
  vi.stubGlobal("fetch", fetch);
  return fetch;
};

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("asks again until the check is done", async () => {
  serve(job("running"), job("succeeded"));
  const done = checkForUpdatesNow();
  await vi.advanceTimersByTimeAsync(1000);
  await expect(done).resolves.toEqual(updateState);
});

it("says why a check failed", async () => {
  serve(job("failed", "Worker stopped."));
  await expect(checkForUpdatesNow()).rejects.toThrow("Worker stopped.");
});

it("passes on the server's error", async () => {
  serve(Response.json({ error: "Not found." }, { status: 404 }));
  await expect(checkForUpdatesNow()).rejects.toThrow("Not found.");
});

it("gives up after a minute", async () => {
  const fetch = serve();
  fetch.mockImplementation(async () => job("queued"));
  const done = expect(checkForUpdatesNow()).rejects.toThrow("still running");
  await vi.advanceTimersByTimeAsync(60_000);
  await done;
  expect(fetch).toHaveBeenCalledTimes(61);
});
