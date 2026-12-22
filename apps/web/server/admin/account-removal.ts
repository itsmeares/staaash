import { accountDeleteDedupeKey } from "@staaash/db/account-deletion";
import { getDb } from "@staaash/db/client";
import { ACCOUNT_DELETE_JOB_KIND } from "@staaash/db/jobs";

import type { AuthUser } from "@/server/auth/types";

const STUCK_MESSAGE = "The delete stopped before it finished.";

// A finished job has removed the person, so a later read finds them gone.
const LIVE_STATUSES = new Set(["queued", "running", "succeeded"]);

/**
 * Deletes with no job left to finish them: it gave up or was cancelled.
 * Maps each such person to the job's last error.
 */
export const findStuckDeletes = async (
  users: Pick<AuthUser, "id" | "deletingAt" | "deleteStop">[],
) => {
  const deleting = users.filter((user) => user.deletingAt && !user.deleteStop);
  const stuck = new Map<string, string>();
  if (deleting.length === 0) return stuck;
  const jobs = await getDb()
    .selectFrom("BackgroundJob")
    .select(["dedupeKey", "status", "lastError"])
    .where("kind", "=", ACCOUNT_DELETE_JOB_KIND)
    .where(
      "dedupeKey",
      "in",
      deleting.map((user) => accountDeleteDedupeKey(user.id)),
    )
    .orderBy("createdAt", "desc")
    .execute();
  for (const user of deleting) {
    const latest = jobs.find(
      (job) => job.dedupeKey === accountDeleteDedupeKey(user.id),
    );
    if (!latest || !LIVE_STATUSES.has(latest.status)) {
      stuck.set(user.id, latest?.lastError ?? STUCK_MESSAGE);
    }
  }
  return stuck;
};

/**
 * What the owner needs to turn an account off or delete it: its state, a
 * delete that stopped, and what a delete takes away. Counts only, never names.
 */
export const getAccountRemovalView = async (user: AuthUser) => {
  const db = getDb();
  const [shareLinks, versions, stuck] = await Promise.all([
    db
      .selectFrom("ShareLink")
      .select((eb) => eb.fn.countAll().as("count"))
      .where("createdByUserId", "=", user.id)
      .where("revokedAt", "is", null)
      .executeTakeFirstOrThrow(),
    db
      .selectFrom("FileVersion")
      .select((eb) => eb.fn.countAll().as("count"))
      .where("ownerUserId", "=", user.id)
      .executeTakeFirstOrThrow(),
    findStuckDeletes([user]),
  ]);
  return {
    removable: !user.isOwner,
    disabledAt: user.disabledAt,
    deletingAt: user.deletingAt,
    stop: user.deleteStop,
    stuck: stuck.get(user.id) ?? null,
    shareLinks: Number(shareLinks.count),
    versions: Number(versions.count),
  };
};
