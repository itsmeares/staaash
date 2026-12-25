import type { InferResponseType } from "hono/client";
import type { api } from "../../lib/api";
import type { Plain } from "../../lib/plain";
import type { InstanceHealthSummary } from "../../server/types";
import type { UpdateState } from "../../server/admin/updates";
import { version } from "../../../../package.json";
import {
  OCR_LANGUAGES,
  OCR_MODES,
  automaticOcrMode,
  scanPlan,
} from "@staaash/config/ocr";
import {
  type State,
  jobKinds,
  removeItems,
  sampleDisk,
  timestamp,
} from "./state";
import { backupsStatus } from "./backups";
import { storageView } from "./views";
import {
  activeReviewSamples,
  fixedChangesView,
  reviewSummary,
} from "./storage-review";

function updateStatus(state: State): UpdateState["status"] {
  if (!state.settings.updateCheckEnabled) return "off";
  if (state.scenario === "update") return "update-available";
  return state.scenario === "error" ? "error" : "up-to-date";
}
/** The Search settings' status: a 4-core worker with every tool, reading the sample drive. */
export function textReadingView(state: State) {
  const { ocrMode, ocrLanguages } = state.settings;
  const saved = OCR_MODES.find((mode) => mode === ocrMode) ?? null;
  const mode = saved ?? automaticOcrMode(4);
  const tools = {
    pdftotext: "25.12.0",
    pdftoppm: true,
    tesseract: "5.5.2",
    languages: Object.keys(OCR_LANGUAGES),
    ffmpeg: true,
  };
  const busy = state.scenario === "busy";
  return {
    saved,
    mode,
    languages: ocrLanguages,
    cpus: 4,
    tools,
    scan: scanPlan(mode, ocrLanguages, tools),
    summary: {
      read: state.files.length - (busy ? 3 : 0),
      waiting: busy ? 3 : 0,
      failed: state.scenario === "error" ? 1 : 0,
      pagesWaiting: busy && mode !== "off" ? 42 : 0,
    },
  };
}

export function updateView(state: State): UpdateState {
  const latest =
    state.scenario === "update"
      ? {
          version: "2.2.0",
          name: "v2.2.0",
          notes:
            "Staaash 2.2 keeps older versions of your files for 30 days so a bad save never costs you work, hides private files behind a PIN that stays out of search, Recent and shares, and edits text, Markdown and CSV files right in the browser. Try it in your browser at [demo.staaash.org](https://demo.staaash.org/).\n\n## ⚠️ Upgrade notes\n\n- This release runs 8 database migrations. You cannot go back to an older version without a backup. Back up your database and files together first.\n- `docker-compose.yml` changed. Download the new one from this release and replace your old one.\n- `example.env` has a new setting: `STAAASH_USER`. Your `.env` keeps working without it.\n\n## 🌟 Highlights\n\n- **Version history.** Replacing a file keeps the older version for 30 days. Open it, or bring it back.\n- **Locked folder.** Keep private files behind a PIN. They stay out of search, Recent and shares.\n- **Edit text files.** Edit text, Markdown and CSV files right in the browser.\n- **RAW, HEIC and TIFF photos.** Open camera photos without converting them first.\n- **Upload-only links.** Let anyone send files to a folder without seeing what is in it.\n\n## ✨ New features\n\n- *(files)* Keep older versions of replaced files (#694) by @itsmeares\n- *(files)* Add a Locked folder behind a PIN (#693) by @itsmeares\n- *(files)* Edit text, Markdown and CSV files in the browser (#706) by @itsmeares\n- *(sharing)* Add upload-only links (#728) by @itsmeares\n\n## 🐛 Bug fixes\n\n- *(auth)* Wait after five wrong passwords (#734) by @itsmeares\n- *(install)* Allow any character in the database password (#739) by @itsmeares\n\n## ❤️ Contributors\n\nThank you @itsmeares.",
          publishedAt: timestamp,
          url: "https://github.com/itsmeares/staaash/releases/tag/v2.2.0",
        }
      : null;
  return {
    // The offered release is fixed, so the install sits one release before it.
    currentVersion: latest ? "2.1.0" : version,
    enabled: state.settings.updateCheckEnabled,
    channel: state.settings.updateChannel ?? "rc",
    channelChosen: !!state.settings.updateChannel,
    repository: null,
    lastCheckedAt: timestamp,
    error: state.scenario === "error" ? "Sample update check failed." : null,
    status: updateStatus(state),
    latest,
    missed: latest ? [latest] : [],
    kind: latest ? "minor" : null,
  };
}
export function storageSummary(state: State) {
  const rows = state.users.map((user) => {
    const files = state.files.filter((f) => f.ownerUserId === user.id);
    return {
      userId: user.id,
      email: user.email,
      storageId: user.storageId,
      displayName: user.displayName,
      isOwner: user.role === "owner",
      isAdmin: user.role !== "member",
      createdAt: user.createdAt,
      retainedFileCount: files.length,
      retainedFolderCount: state.folders.filter(
        (f) => f.ownerUserId === user.id && !f.isFilesRoot,
      ).length,
      retainedBytes: String(storageView(state, user.id).usedBytes),
      lastContentActivityAt: files.length ? timestamp : null,
    };
  });
  return {
    rows,
    totalUsers: rows.length,
    retainedFileCount: rows.reduce((sum, r) => sum + r.retainedFileCount, 0),
    retainedFolderCount: rows.reduce(
      (sum, r) => sum + r.retainedFolderCount,
      0,
    ),
    retainedBytes: String(
      rows.reduce((sum, r) => sum + Number(r.retainedBytes), 0),
    ),
  };
}
const disk = {
  capacityBytes: sampleDisk.capacityBytes,
  usedBytes: sampleDisk.usedBytes,
};
export function jobsView(state: State) {
  const statusCounts = {
    queued: 0,
    running: 0,
    succeeded: 0,
    failed: 0,
    dead: 0,
    cancelled: 0,
    total: state.jobs.length,
  };
  const countsByKind: Record<string, Partial<typeof statusCounts>> = {};
  for (const job of state.jobs) {
    statusCounts[job.status]++;
    const counts = countsByKind[job.kind] ?? {};
    counts[job.status] = (counts[job.status] ?? 0) + 1;
    countsByKind[job.kind] = counts;
  }
  const summary = {
    statusCounts,
    countsByKind,
    oldestQueuedAgeSeconds: null,
    oldestDueQueuedAgeSeconds: null,
    nextQueuedRunAt: null,
    staleRunning: 0,
    failed: statusCounts.failed,
    dead: statusCounts.dead,
    workers: [
      {
        id: "sample-worker",
        hostname: "sample-drive",
        pid: 100,
        version,
        startedAt: timestamp,
        lastHeartbeatAt: new Date().toISOString(),
        stoppedAt: null,
        status: "idle",
        currentJobId: null,
        metadataJson: {},
        createdAt: timestamp,
        updatedAt: timestamp,
      },
    ],
  };
  const lastRuns = Object.fromEntries(state.jobs.map((j) => [j.kind, j]));
  return {
    initialLastRuns: lastRuns,
    initialProblems: state.jobs.filter(
      (j) => j.status === "failed" || j.status === "dead",
    ),
    initialSummary: summary,
    jobKinds: [...jobKinds],
  } satisfies InferResponseType<typeof api.api.views.admin.jobs.$get, 200>;
}
function mutationHealth(
  state: State,
): Plain<InstanceHealthSummary>["storageMutations"] {
  const active = activeReviewSamples(state).map((sample) => ({
    id: sample.id,
    kind: sample.kind,
    status: "recovery_required" as const,
    ownerUserId: sample.ownerUserId,
    createdAt: timestamp,
    ageMs: 120000,
    lastError: sample.lastError,
    canRetryNow: false,
    safePathLabels: sample.inspection.places.map((place) => place.label),
  }));
  if (!active.length) return { counts: {}, oldest: null, active: [] };
  const {
    lastError: _error,
    canRetryNow: _retry,
    safePathLabels: _labels,
    ...oldest
  } = active[0]!;
  return {
    counts: { recovery_required: active.length },
    oldest,
    active,
  };
}
const checkStatus = (failed: boolean) =>
  failed ? ("error" as const) : ("healthy" as const);
export function healthView(state: State): Plain<InstanceHealthSummary> {
  const failed = state.scenario === "error";
  const incidents = failed ? ["Sample job needs attention."] : [];
  const reviewing = activeReviewSamples(state).length > 0;
  if (reviewing) incidents.push("STORAGE_RECOVERY_REQUIRED");
  const counts = jobsView(state).initialSummary.statusCounts;
  return {
    ok: incidents.length === 0,
    failures: incidents,
    operational: {
      status: checkStatus(incidents.length > 0),
      incidents,
    },
    checks: {
      app: { status: "healthy" },
      database: { status: "healthy" },
      storage: { status: checkStatus(failed) },
      settings: { status: "healthy" },
      storageMutations: { status: checkStatus(reviewing) },
      queue: { status: "healthy" },
    },
    worker: {
      status: "healthy",
      lastSeenAt: new Date().toISOString(),
      message: "Sample worker is ready.",
    },
    queue: {
      queued: counts.queued,
      running: counts.running,
      failed: counts.failed,
      dead: counts.dead,
      cancelled: counts.cancelled,
      oldestQueuedAgeSeconds: null,
      staleRunning: 0,
      status: failed ? "warning" : "healthy",
      probeStatus: "healthy",
    },
    reconciliation:
      state.scenario === "error"
        ? {
            status: "warning",
            runStatus: "succeeded",
            lastCompletedAt: timestamp,
            missingOriginalCount: 1,
            orphanedStorageCount: 0,
            message: "1 sample file is missing from the disk.",
          }
        : {
            status: "healthy",
            runStatus: "succeeded",
            lastCompletedAt: timestamp,
            missingOriginalCount: 0,
            orphanedStorageCount: 0,
            message: "Sample files match their records.",
          },
    storageMutations: mutationHealth(state),
    storageWarnings: {
      status: "healthy",
      freeBytes: sampleDisk.freeBytes,
      totalBytes: disk.capacityBytes,
      message: "Sample disk has space.",
    },
    version: {
      currentVersion: updateView(state).currentVersion,
      lastUpdateCheckAt: timestamp,
      updateStatus: updateView(state).status,
      latestVersion: updateView(state).latest?.version ?? null,
    },
  };
}
export function adminOverview(state: State) {
  const health = healthView(state);
  const storage = storageSummary(state);
  return {
    summary: {
      health,
      backups: backupsStatus(state),
      storage,
      jobs: { ...health.queue, total: state.jobs.length },
      space: [...storage.rows]
        .sort((a, b) => Number(b.retainedBytes) - Number(a.retainedBytes))
        .map((row) => ({
          userId: row.userId,
          name: row.displayName ?? row.email,
          bytes: row.retainedBytes,
        })),
      nearLimit: state.users.flatMap((u) => {
        const used = storageView(state, u.id).usedBytes;
        const limit = Number(u.storageLimitBytes ?? 0);
        return limit > 0 && used * 100 >= limit * 90
          ? [
              {
                userId: u.id,
                name: u.displayName ?? u.email,
                usedBytes: String(used),
                limitBytes: String(limit),
              },
            ]
          : [];
      }),
      shareLinks: state.shares.filter(
        (share) =>
          !share.revokedAt && new Date(share.expiresAt).getTime() > Date.now(),
      ).length,
      users: {
        total: state.users.length,
        owners: state.users.filter((u) => u.role === "owner").length,
        admins: state.users.filter((u) => u.role === "admin").length,
        members: state.users.filter((u) => u.role === "member").length,
        // A pending first-run step is the sample's unfinished onboarding.
        notSetUp: state.users.filter((u) => state.firstRuns.has(u.id)).length,
      },
      updates: updateView(state),
    },
    disk,
  } satisfies InferResponseType<typeof api.api.views.admin.overview.$get, 200>;
}
export function adminStorage(state: State, mutationId?: string) {
  return {
    summary: storageSummary(state),
    mutations: healthView(state)
      .storageMutations.active.filter(
        (mutation) => !mutationId || mutation.id === mutationId,
      )
      .map((mutation) => ({ ...mutation, review: reviewSummary(mutation.id) })),
    fixed: fixedChangesView(state),
    isOwner: state.userId === "owner",
  } satisfies InferResponseType<typeof api.api.views.admin.storage.$get, 200>;
}
export function adminMaintenance(state: State) {
  const health = healthView(state);
  const review = activeReviewSamples(state).length;
  return {
    storage: { review, finishing: 0, fixed: fixedChangesView(state).length },
    restore: health.reconciliation,
    isOwner: state.userId === "owner",
  } satisfies InferResponseType<
    typeof api.api.views.admin.maintenance.$get,
    200
  >;
}
/** The note a turned-off or deleting account shows, like the server's. */
export const accessNote = (user: State["users"][number]) =>
  user.deletingAt
    ? user.deleteStop
      ? "Delete stopped. It needs you."
      : "Being deleted"
    : user.disabledAt
      ? "Turned off. Can't sign in."
      : user.note;

/** A confirmed sample delete takes a few seconds, then the person is gone. */
export function settleDeletes(state: State) {
  const done = state.users.filter(
    (user) =>
      user.deletingAt &&
      !user.deleteStop &&
      Date.now() - user.deletingAt > 4000,
  );
  for (const user of done) {
    state.users = state.users.filter((other) => other.id !== user.id);
    const owned = [...state.files, ...state.folders].filter(
      (item) => item.ownerUserId === user.id,
    );
    removeItems(state, new Set(owned.map((item) => item.id)));
    state.shares = state.shares.filter((share) => share.ownerId !== user.id);
  }
}

export function adminUsers(state: State, origin: string) {
  settleDeletes(state);
  const rowOf = new Map(storageSummary(state).rows.map((r) => [r.userId, r]));
  return {
    canInvite: state.userId === "owner",
    sso: null,
    signInUrl: `${origin}/`,
    users: state.users.map((u) => ({
      ...u,
      note: accessNote(u),
      storageUsedBytes: String(storageView(state, u.id).usedBytes),
      files: rowOf.get(u.id)?.retainedFileCount ?? 0,
      lastActiveAt: rowOf.get(u.id)?.lastContentActivityAt ?? null,
    })),
  } satisfies InferResponseType<typeof api.api.views.admin.users.$get, 200>;
}
