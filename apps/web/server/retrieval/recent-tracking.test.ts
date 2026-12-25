import { expect, it, vi } from "vite-plus/test";

const recordFileAccess = vi.hoisted(() => vi.fn());

vi.mock("./service", () => ({ retrievalService: { recordFileAccess } }));

import { recordFileAccessBestEffort } from "./recent-tracking";

it("logs a failed write and carries on", async () => {
  const log = vi.spyOn(console, "error").mockReturnValue(undefined);
  recordFileAccess.mockRejectedValueOnce(new Error("db down"));

  await expect(
    recordFileAccessBestEffort({
      actorUserId: "user-1",
      fileId: "file-1",
      action: "opened",
    }),
  ).resolves.toBeUndefined();

  expect(log).toHaveBeenCalledWith(
    expect.stringContaining("recent-tracking"),
    expect.objectContaining({ fileId: "file-1", action: "opened" }),
  );
});
