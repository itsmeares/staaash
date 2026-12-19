import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { getRequestSession } from "@/server/auth/guards";
import { liveSocket } from "@/server/live";

vi.mock("@/server/auth/guards", () => ({ getRequestSession: vi.fn() }));
vi.mock("@staaash/db/notifications", () => ({
  listenForNotifications: () => () => {},
}));

afterEach(() => vi.useRealTimers());

describe("liveSocket", () => {
  it("closes for a retry, without crashing, when the session lookup fails", async () => {
    vi.useFakeTimers();
    vi.mocked(getRequestSession).mockRejectedValue(new Error("db down"));
    const ws = { close: vi.fn(), send: vi.fn(), raw: { ping: vi.fn() } };
    const events = liveSocket({ userId: "u", owner: false, token: "t" });
    events.onOpen?.(new Event("open"), ws as never);

    await vi.advanceTimersByTimeAsync(30_000);

    expect(ws.close).toHaveBeenCalledWith(1011, "Try again");
    expect(ws.raw.ping).not.toHaveBeenCalled();
  });
});
