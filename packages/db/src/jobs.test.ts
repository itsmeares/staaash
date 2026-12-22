import { expect, it, vi } from "vite-plus/test";

import type { Db } from "./client";
import { ensureBackgroundJobScheduled, UPDATE_CHECK_JOB_KIND } from "./jobs";

it("stops trying to queue a job when others keep getting in the way", async () => {
  const error = Object.assign(new Error("could not serialize access"), {
    code: "40001",
  });
  const execute = vi.fn().mockRejectedValue(error);
  const client = {
    transaction: () => ({ setIsolationLevel: () => ({ execute }) }),
  } as unknown as Db;
  const clock = vi
    .spyOn(Date, "now")
    .mockReturnValueOnce(0)
    .mockReturnValue(5_001);
  try {
    await expect(
      ensureBackgroundJobScheduled({
        kind: UPDATE_CHECK_JOB_KIND,
        runAt: new Date("2026-04-01T12:00:00.000Z"),
        client,
      }),
    ).rejects.toBe(error);
    expect(execute).toHaveBeenCalledOnce();
  } finally {
    clock.mockRestore();
  }
});
