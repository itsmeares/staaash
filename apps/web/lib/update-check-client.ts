import { api, read } from "@/lib/api";

const MAX_CHECKS = 60;

/** Queues a check and waits up to a minute for its answer. */
export const checkForUpdatesNow = async () => {
  const { jobId } = await read(api.api.admin.updates.check.$post());
  for (let checks = 1; ; checks += 1) {
    const { job, updateState } = await read(
      api.api.admin.updates.check.$get({ query: { jobId } }),
    );
    if (job.status === "succeeded") return updateState;
    if (["failed", "dead", "cancelled"].includes(job.status)) {
      throw new Error(job.lastError ?? `Update check ${job.status}.`);
    }
    if (checks === MAX_CHECKS) {
      throw new Error(
        "Update check is still running. Refresh this page to view its result.",
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
};
