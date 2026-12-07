import { accountDeleteDedupeKey } from "@staaash/db/account-deletion";
import { getPrisma } from "@staaash/db/client";
import { ACCOUNT_DELETE_JOB_KIND } from "@staaash/db/jobs";

import type { AuthUser } from "@/server/auth/types";

/**
 * What the owner needs to turn an account off or delete it: its state, the
 * delete job while one exists, and what a delete takes away. Counts only,
 * never names.
 */
export const getAccountRemovalView = async (user: AuthUser) => {
  const prisma = getPrisma();
  const [shareLinks, versions, job] = await Promise.all([
    prisma.shareLink.count({
      where: { createdByUserId: user.id, revokedAt: null },
    }),
    prisma.fileVersion.count({ where: { ownerUserId: user.id } }),
    user.deletingAt
      ? prisma.backgroundJob.findFirst({
          where: {
            kind: ACCOUNT_DELETE_JOB_KIND,
            dedupeKey: accountDeleteDedupeKey(user.id),
          },
          orderBy: { createdAt: "desc" },
          select: { status: true, lastError: true },
        })
      : null,
  ]);
  return {
    removable: !user.isOwner,
    disabledAt: user.disabledAt,
    deletingAt: user.deletingAt,
    stop: user.deleteStop,
    // No job left to finish it: it gave up, or ended without a stop.
    stuck:
      user.deletingAt &&
      !user.deleteStop &&
      !(job && ["queued", "running"].includes(job.status))
        ? (job?.lastError ?? "The delete stopped before it finished.")
        : null,
    shareLinks,
    versions,
  };
};
