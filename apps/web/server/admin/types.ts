import type { getBackupsStatus } from "./backups";
import type {
  AdminBackgroundJobListResult as DbAdminBackgroundJobListResult,
  AdminStorageUsageSummary as DbAdminStorageUsageSummary,
  AdminUserStorageRow as DbAdminUserStorageRow,
} from "@staaash/db/admin";
import type { UpdateState } from "./updates";

import type {
  InstanceHealthSummary,
  QueueBacklogSummary,
  RestoreReconciliationHealthSummary,
} from "@/server/types";
import type {
  RestoreReconciliationIssueDetails,
  RestoreReconciliationRunRecord as DbRestoreReconciliationRunRecord,
} from "@staaash/db/reconciliation";

export type AdminUserStorageRow = DbAdminUserStorageRow;

export type AdminStorageSummary = DbAdminStorageUsageSummary;

export type AdminJobListResponse = DbAdminBackgroundJobListResult;

export type AdminRestoreReconciliationRun = DbRestoreReconciliationRunRecord;

export type AdminIntegritySummary = {
  health: RestoreReconciliationHealthSummary;
  latestRun: AdminRestoreReconciliationRun | null;
  recentRuns: AdminRestoreReconciliationRun[];
  hasActiveRun: boolean;
};

export type AdminOverviewSummary = {
  health: InstanceHealthSummary;
  backups: Awaited<ReturnType<typeof getBackupsStatus>>;
  storage: Pick<
    AdminStorageSummary,
    "totalUsers" | "retainedFileCount" | "retainedFolderCount" | "retainedBytes"
  >;
  space: { userId: string; name: string; bytes: bigint }[];
  nearLimit: {
    userId: string;
    name: string;
    usedBytes: bigint;
    limitBytes: bigint;
  }[];
  shareLinks: number;
  jobs: QueueBacklogSummary & {
    total: number;
  };
  users: {
    total: number;
    owners: number;
    admins: number;
    members: number;
    notSetUp: number;
  };
  updates: UpdateState;
};

export type JsonAdminUserStorageRow = Omit<
  AdminUserStorageRow,
  "retainedBytes" | "createdAt" | "lastContentActivityAt"
> & {
  retainedBytes: string;
  createdAt: string;
  lastContentActivityAt: string | null;
};

export type JsonAdminStorageSummary = Omit<
  AdminStorageSummary,
  "retainedBytes" | "rows"
> & {
  retainedBytes: string;
  rows: JsonAdminUserStorageRow[];
};

export type JsonAdminJobListResponse = Omit<AdminJobListResponse, "items"> & {
  items: Array<
    Omit<
      AdminJobListResponse["items"][number],
      | "runAt"
      | "lockedAt"
      | "leaseExpiresAt"
      | "timeoutAt"
      | "startedAt"
      | "completedAt"
      | "cancelledAt"
      | "createdAt"
      | "updatedAt"
    > & {
      runAt: string;
      lockedAt: string | null;
      leaseExpiresAt: string | null;
      timeoutAt: string | null;
      startedAt: string | null;
      completedAt: string | null;
      cancelledAt: string | null;
      createdAt: string;
      updatedAt: string;
      ownerName?: string | null;
    }
  >;
};

export type JsonRestoreReconciliationIssueDetails =
  RestoreReconciliationIssueDetails;

export type JsonAdminRestoreReconciliationRun = Omit<
  AdminRestoreReconciliationRun,
  "startedAt" | "completedAt" | "createdAt" | "updatedAt" | "details"
> & {
  startedAt: string | null;
  completedAt: string | null;
  createdAt: string;
  updatedAt: string;
  details: JsonRestoreReconciliationIssueDetails;
};

export type JsonAdminIntegritySummary = Omit<
  AdminIntegritySummary,
  "latestRun" | "recentRuns"
> & {
  latestRun: JsonAdminRestoreReconciliationRun | null;
  recentRuns: JsonAdminRestoreReconciliationRun[];
};
