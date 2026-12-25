import {
  getAdminStorageUsageSummary as getDbAdminStorageUsageSummary,
  type AdminStorageUsageSummary,
} from "@staaash/db/admin";

export const getAdminStorageSummary = async () => {
  const summary = await getDbAdminStorageUsageSummary();

  return {
    ...summary,
    rows: [...summary.rows].sort(
      (left, right) =>
        (right.retainedBytes > left.retainedBytes
          ? 1
          : right.retainedBytes < left.retainedBytes
            ? -1
            : 0) || left.email.localeCompare(right.email),
    ),
  } satisfies AdminStorageUsageSummary;
};
