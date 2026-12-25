import { expect, it, vi } from "vite-plus/test";

import { getRequestSession } from "@/server/auth/guards";
import { app } from "@/server/http/app";

const mocks = vi.hoisted(() => ({
  notify: (_channel: string, _payload: string) => {},
  unsubscribe: vi.fn(),
}));
vi.mock("@/server/auth/guards", () => ({ getRequestSession: vi.fn() }));
vi.mock("@staaash/db/notifications", () => ({
  listenForNotifications: (options: {
    onNotification: typeof mocks.notify;
  }) => {
    mocks.notify = options.onNotification;
    return mocks.unsubscribe;
  },
}));

// Nothing awaits a notification, so an error in one would end the server.
it("ends the stream, not the server, when the session lookup fails", async () => {
  vi.useFakeTimers();
  vi.mocked(getRequestSession).mockResolvedValue({
    user: { id: "u", preferences: { onboardingCompletedAt: new Date() } },
  } as never);
  const response = await app.request("/api/sync/events");
  expect(response.status).toBe(200);

  vi.mocked(getRequestSession).mockRejectedValue(new Error("db down"));
  mocks.notify(
    "storage_changes",
    JSON.stringify({ ownerUserId: "u", latestSeq: "2" }),
  );
  expect(await response.text()).toBe("");
  await vi.advanceTimersByTimeAsync(60_000);
  expect(mocks.unsubscribe).toHaveBeenCalled();
  vi.useRealTimers();
});
