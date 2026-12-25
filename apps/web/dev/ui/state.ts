import type { FirstRunKind } from "../../components/public/first-run";
import { sampleBackups } from "./backup-samples";
import { photoSamples, sampleFiles } from "./fixtures";
import { demoFiles, demoFolders, demoPeople, type DemoFolderKey } from "./demo";
import { demoAccount, demoShareToken } from "../../lib/demo";
import type { InferResponseType } from "hono/client";
import type { api } from "../../lib/api";
import type { Plain } from "../../lib/plain";
import { plain } from "../../lib/plain";
import {
  resolveUploadMimeType,
  resolveViewerKind,
} from "@staaash/config/media-types";
import { formatBytes } from "../../lib/format-bytes";
import type { KeyView } from "../../server/auth/keys";
import type { FileSummary, FolderSummary } from "../../server/files/types";
import type { Passkey } from "../../src/workspace/settings/passkeys-tile";
import type { RecentClientItem } from "../../src/workspace/recent/recent-helpers";
import {
  settingsSchema,
  SETTINGS_DEFAULTS,
} from "../../server/admin/settings-schema";

// The drive name lives on Instance; the sample keeps it in state.instanceName.
const defaultSettings = () => {
  const { instanceName: _, ...settings } = settingsSchema.parse({
    ...SETTINGS_DEFAULTS,
    instanceName: "Staaash",
  });
  return settings;
};

export const scenarios = {
  owner: "Owner with a populated drive",
  admin: "Admin with a populated drive",
  member: "Member with a private drive",
  "signed-out": "Sign in with any sample account",
  setup: "Set up a new drive",
  "setup-no-backup": "Set up a new drive, with no backup to restore",
  onboarding: "Welcome a new member",
  invited: "New member with a temporary password",
  "admin-unavailable": "Admin pages unavailable",
  password: "Change a temporary password",
  empty: "Owner with an empty drive",
  duplicates: "Owner with extra copies to clean up",
  error: "Failed jobs and unavailable admin health",
  busy: "Storage recovery and generating previews",
  "files-missing": "The disk with the files is not connected",
  lost: "Files whose content is missing",
  update: "An update is available",
  review: "Storage changes that need review",
  recovered: "Member with a copy Staaash kept",
  demo: "The public demo drive",
  "locked-sign-in": "Owner with no password, for Locked's Forgot PIN",
  "two-step": "Two-step sign-in for everyone: the admin still has to set it up",
  removal: "A turned-off admin and a member whose delete stopped",
} as const;
export type Scenario = keyof typeof scenarios;
export const timestamp = "2026-10-29T12:00:00.000Z";
/** When a change happens: the real time in the demo, a fixed one in dev so samples repeat. */
export const changedAt = (state: { scenario: Scenario }) =>
  state.scenario === "demo" ? new Date().toISOString() : timestamp;
export const password = "preview-password";
export const jobKinds = [
  "staging.cleanup",
  "trash.retention",
  "file.version.retention",
  "update.check",
  "restore.reconcile",
  "media.derivative.generate",
  "media.derivative.cleanup",
  "zip.archive.cleanup",
  "file.text.read",
  "backup.run",
  "backup.check",
] as const;
type Job = InferResponseType<
  typeof api.api.views.admin.jobs.$get,
  200
>["initialProblems"][number];
export function sampleJob(
  kind: (typeof jobKinds)[number],
  id: string,
  status: Job["status"] = "succeeded",
): Job {
  return {
    id,
    kind,
    status,
    queueName: "default",
    priority: 0,
    payloadJson: {},
    progressJson: null,
    ownerName: kind === "media.derivative.generate" ? "Alex Morgan" : null,
    dedupeKey: null,
    runAt: timestamp,
    lockedAt: null,
    leaseExpiresAt: null,
    timeoutAt: null,
    cancelledAt: null,
    cancelledByUserId: null,
    lockedBy: null,
    startedAt: timestamp,
    completedAt: status === "running" ? null : timestamp,
    attemptCount: 1,
    maxAttempts: 3,
    lastError: status === "failed" ? "Sample job could not finish." : null,
    errorCode: null,
    createdAt: timestamp,
    updatedAt: timestamp,
  };
}
export type File = Omit<Plain<FileSummary>, "locked"> & {
  /** Inside Locked; samples start outside it. */
  locked?: boolean;
  asset: string;
  thumbnailAsset?: string;
  /** A demo backup's listed size; its bytes are a small sample. */
  shownSizeBytes?: number;
  favorite: boolean;
  pinned: boolean;
};
export type Folder = Omit<Plain<FolderSummary>, "locked" | "isLockedRoot"> & {
  locked?: boolean;
  isLockedRoot?: boolean;
  favorite: boolean;
  pinned: boolean;
};
type UserRow = InferResponseType<
  typeof api.api.views.admin.users.$get,
  200
>["users"][number];
type Preferences = InferResponseType<
  typeof api.api.views.settings.$get,
  200
>["prefs"];
type User = UserRow & {
  storageId: string;
  createdAt: string;
  prefs: Preferences;
  disabledAt: string | null;
  /** When the delete was confirmed, in ms, so the sample can finish it. */
  deletingAt: number | null;
  deleteStop: { reason: "unknown_files"; files: number } | null;
};

const firstRunByScenario: Partial<
  Record<Scenario, Exclude<FirstRunKind, "owner-setup">>
> = { invited: "member-password", onboarding: "member", password: "password" };
type SampleVersion = {
  id: string;
  mimeType: string;
  sizeBytes: number;
  savedAt: string;
  replacedAt: string;
  /** False when its bytes are gone from disk, like the server's check. */
  available?: boolean;
  editSessionId?: string;
  keptUntilDeleted?: boolean;
};

const DAY_MS = 24 * 60 * 60 * 1000;

/** Older contents of one sample file, so the Versions section has something to show. */
const seedVersions = (state: State) => {
  const file = state.files.find((item) => item.id === "owner-notes");
  if (!file) return;
  const before = (days: number) =>
    new Date(Date.parse(file.modifiedAt) - days * DAY_MS).toISOString();
  state.versions.set(
    file.id,
    [
      {
        id: "notes-v3",
        savedAt: before(2),
        replacedAt: before(0),
        sizeBytes: 1840,
      },
      {
        id: "notes-v2",
        savedAt: before(5),
        replacedAt: before(2),
        sizeBytes: 1312,
      },
      {
        id: "notes-v1",
        savedAt: before(13),
        replacedAt: before(5),
        sizeBytes: 604,
        available: false,
      },
      {
        id: "notes-v0",
        savedAt: before(20),
        replacedAt: before(13),
        sizeBytes: 412,
        keptUntilDeleted: true,
      },
    ].map((version) => ({ ...version, mimeType: file.mimeType })),
  );
};

const sampleKeys = (scenario: Scenario) =>
  new Map<string, KeyView[]>([
    [
      "owner",
      [
        {
          id: "key-claude",
          name: "Claude Code",
          use: "ai",
          readOnly: false,
          folder: { id: "folder-trips", name: "Trips" },
          lastUsedAt: timestamp,
          expiresAt: "2027-01-27T12:00:00.000Z",
          createdAt: timestamp,
        },
        {
          id: "key-backup",
          name: "Nightly backup",
          use: "script",
          readOnly: true,
          folder: null,
          lastUsedAt: timestamp,
          expiresAt: null,
          createdAt: timestamp,
        },
      ],
    ],
    [
      "member",
      // Turned off in the removal sample, so its keys are gone.
      scenario === "removal"
        ? []
        : [
            {
              id: "key-webui",
              name: "Open WebUI",
              use: "ai",
              readOnly: true,
              folder: null,
              lastUsedAt: null,
              expiresAt: "2027-02-25T12:00:00.000Z",
              createdAt: timestamp,
            },
          ],
    ],
  ]);

const sampleTwoStep = (scenario: Scenario) =>
  new Map<string, number>(
    scenario === "two-step"
      ? [
          ["owner", 10],
          ["member", 1],
        ]
      : [],
  );

const samplePasskeys = (scenario: Scenario) =>
  new Map<string, Passkey[]>(
    scenario === "two-step"
      ? [
          [
            "owner",
            [
              {
                id: "passkey-phone",
                name: "Safari on iPhone",
                host: "drive.example.com",
                createdAt: "2026-09-02T09:30:00.000Z",
                lastUsedAt: timestamp,
              },
            ],
          ],
          [
            "member",
            [
              {
                id: "passkey-laptop",
                name: "Chrome on Windows",
                host: "drive.example.com",
                createdAt: "2026-10-14T18:05:00.000Z",
                lastUsedAt: null,
              },
            ],
          ],
        ]
      : [],
  );

export function createState(scenario: Scenario = "owner") {
  const demo = scenario === "demo";
  const people = demo
    ? demoPeople
    : ["owner", "admin", "member"].map((role, index) => ({
        id: role,
        role: role as User["role"],
        email: `${role}@staaash.test`,
        displayName: ["Alex Morgan", "Sam Rivera", "Mia Chen"][index]!,
        avatarUrl: null as string | null,
        storageLimitBytes: role === "owner" ? null : "5368709120",
      }));
  const users: User[] = people.map((person) => ({
    id: person.id,
    email: person.email,
    displayName: person.displayName,
    avatarUrl: person.avatarUrl,
    role: person.role,
    storageId: `sample-${person.id}`,
    storageLimitBytes: person.storageLimitBytes,
    storageUsedBytes: "0",
    files: 0,
    lastActiveAt: null,
    createdAt: timestamp,
    note: null,
    disabledAt:
      scenario === "removal" && person.role !== "owner" ? timestamp : null,
    deletingAt:
      scenario === "removal" && person.role === "member" ? Date.now() : null,
    deleteStop:
      scenario === "removal" && person.role === "member"
        ? { reason: "unknown_files" as const, files: 3 }
        : null,
    prefs: {
      theme: "system",
      timeZone: "UTC",
      showUpdateNotifications: true,
      showFolderPreviews: true,
      showPinsInSidebar: true,
      showLockedInSidebar: true,
      startPage: "home",
      defaultView: "grid",
      clockFormat: "24h",
    },
  }));
  const firstRun = firstRunByScenario[scenario] ?? null;
  const state = {
    scenario,
    userId: [
      "signed-out",
      "setup",
      "setup-no-backup",
      "demo",
      "two-step",
    ].includes(scenario)
      ? (null as string | null)
      : ["member", "onboarding", "password", "invited", "recovered"].includes(
            scenario,
          )
        ? "member"
        : scenario === "admin"
          ? "admin"
          : "owner",
    firstRuns: new Map<string, Exclude<FirstRunKind, "owner-setup">>(
      firstRun ? [["member", firstRun]] : [],
    ),
    instanceName: demo ? "Staaash" : "Sample Drive",
    users,
    passwords: new Map(
      users.map((user) => [user.id, demo ? demoAccount.password : password]),
    ),
    files: [] as File[],
    folders: [] as Folder[],
    shares: [] as Share[],
    uploads: new Map<string, Upload>(),
    blobs: new Map<string, Uint8Array<ArrayBuffer>>(),
    versions: new Map<string, SampleVersion[]>(),
    /** Copies kept on purpose, by the content they had. */
    keptCopies: new Map<string, string>(),
    previewStates: new Map<
      string,
      import("../../lib/media-preview-status").MediaPreviewStatus
    >(),
    unlocked: new Set<string>(),
    /** Each person's Locked: the sample PIN, and whether this preview opened it. */
    locked: new Map<
      string,
      {
        pin: string | null;
        open: boolean;
        failures: number;
        retryAt: number;
        /** Back from the sample provider on Forgot PIN. */
        resetReady?: boolean;
      }
    >(),
    moves: new Map<
      string,
      import("../../server/files/types").BatchMoveOperationResponse
    >(),
    sessions: ["current", "phone"],
    /** People turned off at least once; their old sessions stay gone. */
    signedOut: new Set<string>(
      scenario === "removal" ? ["admin", "member"] : [],
    ),
    keys: sampleKeys(scenario),
    /** Who uses two-step sign-in, and how many recovery codes they have left. */
    twoStep: sampleTwoStep(scenario),
    passkeys: samplePasskeys(scenario),
    settings: {
      ...plain(defaultSettings()),
      requireTwoStep: scenario === "two-step",
      id: "singleton",
      createdAt: timestamp,
      updatedAt: timestamp,
    },
    restore: null as { startedAt: number; stopped: boolean } | null,
    backups: sampleBackups(scenario, sampleDisk),
    recovering: scenario === "busy",
    fixedChanges: [] as import("./storage-review").FixedChange[],
    recoveredNotice: scenario === "recovered",
    jobs: jobKinds
      .map((kind, index) =>
        sampleJob(
          kind,
          `job-${index}`,
          scenario === "error" && index === 0
            ? "failed"
            : scenario === "busy" && index === 0
              ? "running"
              : "succeeded",
        ),
      )
      .concat(failedPreviews(scenario)),
  };
  for (const user of users)
    if (demo) seedDemoDrive(state, user);
    else seedDrive(state, user);
  seedVersions(state);
  return state;
}
// Videos that never got a preview, so the error state shows whose file it was.
const failedPreviews = (scenario: Scenario): Job[] =>
  scenario === "error"
    ? ["Sam Rivera", "Mia Chen"].map((owner, index) => ({
        ...sampleJob("media.derivative.generate", `preview-${index}`, "dead"),
        ownerName: owner,
        // The second one an admin already retried once after it gave up.
        attemptCount: 5 + index,
        maxAttempts: 5,
        lastError: "Couldn't read this file.",
      }))
    : [];
const daysAgo = (days: number) =>
  new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
function seedDemoDrive(state: State, user: User) {
  const person = demoPeople.find((p) => p.id === user.id)!;
  // The owner gets the whole demo drive; the others a slice for the admin pages.
  const slice: readonly DemoFolderKey[] | null =
    user.role === "owner" ? null : person.folders;
  const id = (key: string) => `${user.id}-${key}`;
  const base = {
    ownerUserId: user.id,
    ownerStorageId: user.storageId,
    deletedAt: null as string | null,
    storageRevision: 1,
    favorite: false,
    pinned: false,
  };
  const root: Folder = {
    ...base,
    id: id("root"),
    name: "Files",
    parentId: null,
    isFilesRoot: true,
    color: null,
    createdAt: daysAgo(180),
    updatedAt: daysAgo(180),
    modifiedAt: daysAgo(180),
  };
  const inSlice = (folder: DemoFolderKey | null) =>
    !slice || (folder !== null && slice.includes(folder));
  state.folders.push(
    root,
    ...demoFolders
      .filter((folder) => inSlice(folder.key))
      .map((folder) => ({
        ...base,
        id: id(folder.key),
        name: folder.name,
        parentId: folder.parent ? id(folder.parent) : root.id,
        isFilesRoot: false,
        color: folder.color,
        icon: folder.icon,
        favorite: folder.key === "recipes",
        pinned: "pinned" in folder,
        createdAt: daysAgo(180),
        updatedAt: daysAgo(folder.daysAgo),
        modifiedAt: daysAgo(folder.daysAgo),
      })),
  );
  state.files.push(
    ...demoFiles
      .filter((file) => inSlice(file.folder))
      .map((file) => ({
        ...base,
        id: id(file.key),
        name: file.name,
        mimeType: file.mimeType,
        viewerKind: file.viewerKind,
        asset: file.asset,
        thumbnailAsset: file.thumbnailAsset,
        folderId: file.folder ? id(file.folder) : root.id,
        sizeBytes: 0,
        shownSizeBytes: file.sizeBytes,
        favorite: ["kitchen-idea", "taxes"].includes(file.key),
        createdAt: daysAgo(file.daysAgo),
        updatedAt: daysAgo(file.daysAgo),
        modifiedAt: daysAgo(file.daysAgo),
      })),
  );
  if (person.backup)
    state.files.push({
      ...base,
      id: id("backup"),
      name: person.backup.name,
      mimeType: "application/zip",
      viewerKind: null,
      asset: "demo/old-phone-backup.zip",
      folderId: root.id,
      sizeBytes: 0,
      shownSizeBytes: person.backup.sizeBytes,
      createdAt: daysAgo(person.backup.daysAgo),
      updatedAt: daysAgo(person.backup.daysAgo),
      modifiedAt: daysAgo(person.backup.daysAgo),
    });
  if (!slice) seedDemoExtras(state, user.id, id);
}
/** The owner's trash and share links. */
function seedDemoExtras(
  state: State,
  ownerId: string,
  id: (key: string) => string,
) {
  state.files.push({
    ...state.files.find((file) => file.id === id("kitchen-quote"))!,
    id: id("old-quote"),
    name: "Kitchen quote - first draft.pdf",
    deletedAt: daysAgo(3),
  });
  for (const [key, token, targetType, downloadDisabled] of [
    ["renovation", demoShareToken, "folder", false],
    ["floor-plan", "floor-plan", "file", true],
  ] as const)
    state.shares.push({
      ...viewLink,
      label: key === "renovation" ? "Family" : null,
      id: id(`share-${key}`),
      token,
      ownerId,
      targetId: id(key),
      targetType,
      password: null,
      downloadDisabled,
      expiresAt: daysAgo(-30),
      revokedAt: null,
      createdAt: daysAgo(10),
      updatedAt: daysAgo(10),
    });
  state.shares.push({
    ...viewLink,
    id: id("share-builders"),
    token: "builders",
    ownerId,
    targetId: id("renovation"),
    targetType: "folder",
    password: null,
    downloadDisabled: false,
    expiresAt: daysAgo(-30),
    revokedAt: null,
    createdAt: daysAgo(9),
    updatedAt: daysAgo(9),
    access: "view_upload",
    label: "Builders",
    uploadNote: "Add photos of the site and any new quotes here.",
    senderName: "off",
    receivedFiles: 12,
    receivedBytes: 96_300_000,
    lastReceivedAt: daysAgo(1),
  });
  state.shares.push({
    ...viewLink,
    id: id("share-plans"),
    token: "send-quotes",
    ownerId,
    targetId: id("plans"),
    targetType: "folder",
    password: null,
    downloadDisabled: false,
    expiresAt: daysAgo(-30),
    revokedAt: null,
    createdAt: daysAgo(12),
    updatedAt: daysAgo(12),
    access: "upload",
    uploadTitle: "Send me your quote",
    uploadNote:
      "Drop your quote and any drawings here. PDFs or photos are fine.",
    senderName: "required",
    receivedFiles: 4,
    receivedBytes: 18_400_000,
    lastReceivedAt: daysAgo(2),
  });
}
function seedDrive(state: State, user: User) {
  const folder = (
    suffix: string,
    name: string,
    parent: string | null,
    color: string | null = null,
  ): Folder => ({
    id: `${user.id}-${suffix}`,
    name,
    parentId: parent,
    ownerUserId: user.id,
    ownerStorageId: user.storageId,
    isFilesRoot: parent === null,
    color,
    deletedAt: null,
    createdAt: timestamp,
    updatedAt: timestamp,
    modifiedAt: timestamp,
    favorite: suffix === "photos",
    pinned: suffix === "photos",
    storageRevision: 1,
  });
  const root = folder("root", "Files", null);
  state.folders.push(root);
  if (state.scenario === "empty") return;
  if (state.scenario === "duplicates")
    return seedDuplicates(state, folder("backup", "Phone backup", root.id));
  state.folders.push(
    folder("photos", "Photos", root.id, "blue"),
    folder("documents", "Documents", root.id, "violet"),
    folder("empty", "Empty folder", root.id),
    folder("archive", "Photo archive", root.id, "amber"),
    folder("holiday", "Summer trip", `${user.id}-photos`, "green"),
  );
  if (state.scenario === "recovered" && user.id === "member") {
    state.folders.push({
      ...folder("recovered", "Photos (recovered, 2026-11-25 14-09)", root.id),
      updatedAt: "2026-11-25T14:20:00.000Z",
      modifiedAt: "2026-11-25T14:20:00.000Z",
    });
  }
  sampleFiles.forEach((sample, index) => {
    const updatedAt = new Date(
      Date.parse(timestamp) - index * 36 * 60 * 60 * 1000,
    ).toISOString();
    state.files.push({
      id: `${user.id}-${sample.key}`,
      name: sample.name,
      mimeType: sample.mimeType,
      viewerKind: sample.viewerKind,
      asset: sample.asset,
      thumbnailAsset:
        sample.viewerKind === "video" ? "film-poster.jpg" : undefined,
      folderId: root.id,
      ownerUserId: user.id,
      ownerStorageId: user.storageId,
      sizeBytes: 0,
      deletedAt: null,
      createdAt: updatedAt,
      updatedAt,
      modifiedAt: updatedAt,
      storageRevision: 1,
      favorite: sample.key === "coast",
      pinned: sample.key === "coast",
    });
  });
  const document = state.files.find((file) => file.id === `${user.id}-notes`)!;
  state.files.push({
    ...document,
    id: `${user.id}-expenses`,
    name: "Trip expenses.csv",
    mimeType: "text/csv",
    asset: "expenses.csv",
    folderId: `${user.id}-documents`,
    favorite: false,
    pinned: false,
  });
  // The same office files as the demo drive, to open in the office editor.
  for (const sample of demoFiles.filter((file) => file.viewerKind === "office"))
    state.files.push({
      ...document,
      id: `${user.id}-${sample.key}`,
      name: sample.name,
      mimeType: sample.mimeType,
      viewerKind: "office",
      asset: sample.asset,
      folderId: `${user.id}-documents`,
      favorite: false,
      pinned: false,
    });
  seedPhotos(state, user);
  state.files.push({
    ...state.files.find((f) => f.id === `${user.id}-notes`)!,
    id: `${user.id}-trashed`,
    name: "Old notes.md",
    deletedAt: timestamp,
    favorite: false,
    pinned: false,
  });
  if (state.recovering) {
    for (const suffix of ["photos", "coast", "trashed"]) {
      const item = [...state.folders, ...state.files].find(
        (item) => item.id === `${user.id}-${suffix}`,
      )!;
      item.storageMutation = {
        id: "sample-move",
        kind: "folder_move",
        status: "recovery_required",
      };
    }
  }
  if (state.scenario === "lost")
    for (const suffix of ["coast", "notes", "unknown", "trashed"])
      state.files.find(
        (file) => file.id === `${user.id}-${suffix}`,
      )!.contentMissing = true;
  seedShares(state, user);
}
/** Each line is one content: its size, then its copies, the oldest first. */
const duplicates: [string, number, ...(readonly [string, Partial<File>?])[]][] =
  [
    [
      "film.mp4",
      1840,
      ["VID_20260719 (1).mp4"],
      ["Kitchen walkthrough.mp4"],
      ["Kitchen walkthrough (1).mp4"],
    ],
    // One copy in use, so that one stays.
    ["coast.jpg", 18.4, ["IMG_4183.jpg"], ["IMG_4183.jpg", { favorite: true }]],
    // Two in use, so nothing goes on its own.
    [
      "guide.pdf",
      14.8,
      ["Floor plan.pdf", { pinned: true, favorite: true }],
      ["Floor plan.pdf", { favorite: true }],
    ],
    // Small on its own, not with its copies.
    ["cat.jpg", 0.7, ["Cat.jpg"], ["Cat (1).jpg"], ["Cat (2).jpg"]],
    ["desk.jpg", 0.2, ["Desk.jpg"], ["Desk copy.jpg"]],
    ["backup.bin", 5870, ["Laptop backup.zip"]],
    ["market.jpg", 12, ["Saturday market.jpg"]],
  ];

function seedDuplicates(state: State, backup: Folder) {
  const added = (day: number) =>
    new Date(Date.parse(timestamp) - (90 - day) * DAY_MS).toISOString();
  state.folders.push(backup);
  duplicates.forEach(([asset, megabytes, ...copies], line) =>
    copies.forEach(([name, values], index) => {
      const mimeType = resolveUploadMimeType("", name);
      const at = added(line * 5 + index);
      state.files.push({
        id: `${backup.ownerUserId}-copy-${line}-${index}`,
        name,
        mimeType,
        viewerKind: resolveViewerKind(mimeType, name),
        asset,
        thumbnailAsset: asset === "film.mp4" ? "film-poster.jpg" : undefined,
        folderId: index % 2 ? backup.id : backup.parentId,
        ownerUserId: backup.ownerUserId,
        ownerStorageId: backup.ownerStorageId,
        sizeBytes: 0,
        shownSizeBytes: Math.round(megabytes * 1024 ** 2),
        deletedAt: null,
        createdAt: at,
        updatedAt: at,
        modifiedAt: at,
        storageRevision: 1,
        favorite: false,
        pinned: false,
        ...values,
      });
    }),
  );
}
function seedPhotos(state: State, user: User) {
  const original = state.files.find((file) => file.id === `${user.id}-coast`)!;
  for (let index = 1; index <= 72; index++) {
    const sample = photoSamples[(index - 1) % photoSamples.length]!;
    const updatedAt = new Date(
      Date.parse(timestamp) - index * 24 * 60 * 60 * 1000,
    ).toISOString();
    state.files.push({
      ...original,
      id: `${user.id}-photo-${index}`,
      asset: sample.asset,
      name:
        index === 2
          ? "A very long photograph name to check how file cards wrap on a narrow screen.jpg"
          : `${sample.name.slice(0, -4)} - ${String(index).padStart(2, "0")}.jpg`,
      folderId: photoFolder(user.id, index),
      favorite: index === 1,
      pinned: false,
      createdAt: updatedAt,
      updatedAt,
      modifiedAt: updatedAt,
    });
  }
}
function photoFolder(userId: string, index: number) {
  if (index <= 8) return `${userId}-photos`;
  return index === 9 ? `${userId}-holiday` : `${userId}-archive`;
}
function seedShares(state: State, user: User) {
  for (const [suffix, targetId, targetType, secret, inactive] of [
    ["photo", `${user.id}-coast`, "file", false, false],
    ["folder", `${user.id}-photos`, "folder", false, false],
    ["locked", `${user.id}-guide`, "file", true, false],
    ["locked-folder", `${user.id}-photos`, "folder", true, false],
    ["revoked", `${user.id}-notes`, "file", false, true],
    ["expired", `${user.id}-audio`, "file", false, false],
  ] as const)
    state.shares.push({
      ...viewLink,
      id: `${user.id}-share-${suffix}`,
      token: `${user.id}-${suffix}`,
      ownerId: user.id,
      targetId,
      targetType,
      password: secret ? password : null,
      downloadDisabled: false,
      expiresAt:
        suffix === "expired"
          ? "2020-01-01T00:00:00.000Z"
          : "2036-10-29T12:00:00.000Z",
      revokedAt: inactive ? timestamp : null,
      createdAt: timestamp,
      updatedAt: timestamp,
    });
  state.shares.push({
    ...viewLink,
    id: `${user.id}-share-upload`,
    token: `${user.id}-upload`,
    ownerId: user.id,
    targetId: `${user.id}-documents`,
    targetType: "folder",
    password: null,
    downloadDisabled: false,
    expiresAt: "2036-10-29T12:00:00.000Z",
    revokedAt: null,
    createdAt: timestamp,
    updatedAt: timestamp,
    access: "upload",
  });
  state.shares.push({
    ...viewLink,
    id: `${user.id}-share-view-upload`,
    token: `${user.id}-view-upload`,
    ownerId: user.id,
    targetId: `${user.id}-documents`,
    targetType: "folder",
    password: null,
    downloadDisabled: false,
    expiresAt: "2036-10-29T12:00:00.000Z",
    revokedAt: null,
    createdAt: timestamp,
    updatedAt: timestamp,
    access: "view_upload",
    label: "Family",
    senderName: "off",
  });
}
export type State = ReturnType<typeof createState>;
export type PreviewEnv = {
  Variables: {
    state: State;
    assets: import("./media").Assets;
    /** The drive's public address: the origin, plus the demo's base path. */
    site: string;
  };
};
export type Share = {
  id: string;
  token: string;
  ownerId: string;
  targetId: string;
  targetType: "file" | "folder";
  password: string | null;
  downloadDisabled: boolean;
  expiresAt: string;
  revokedAt: string | null;
  createdAt: string;
  updatedAt: string;
} & LinkFields;
type LinkFields = {
  access: "view" | "view_upload" | "upload";
  label: string | null;
  uploadTitle: string | null;
  uploadNote: string | null;
  senderName: "off" | "optional" | "required";
  uploadLimitBytes: number | null;
  receivedFiles: number;
  receivedBytes: number;
  lastReceivedAt: string | null;
};
export const viewLink: LinkFields = {
  access: "view",
  label: null,
  uploadTitle: null,
  uploadNote: null,
  senderName: "optional",
  uploadLimitBytes: null,
  receivedFiles: 0,
  receivedBytes: 0,
  lastReceivedAt: null,
};
type Upload = {
  id: string;
  name: string;
  mimeType: string;
  folderId: string;
  total: number;
  chunks: Map<number, Uint8Array<ArrayBuffer>>;
  received: number;
  conflictStrategy?: "fail" | "safeRename" | "replace";
  shareId?: string;
  done?: boolean;
};

export class PreviewError extends Error {
  constructor(
    readonly status: 400 | 401 | 403 | 404 | 409 | 410 | 413 | 429 | 503,
    message: string,
    readonly code = "UI_PREVIEW_ERROR",
    readonly details?: { retryAt: string } | { parentId: string | null },
  ) {
    super(message);
  }
}
const MiB = 1024 * 1024;
const GiB = 1024 * MiB;
/** The sample server's disk: room for the household's drives and then some. */
export const sampleDisk = {
  capacityBytes: String(2048 * GiB),
  usedBytes: String(412 * GiB),
  freeBytes: String((2048 - 412) * GiB),
};
/** The demo keeps uploads in the visitor's browser, so it allows real files. */
export const uploadLimits = (state: State) =>
  state.scenario === "demo"
    ? { file: 100 * MiB, total: 500 * MiB }
    : { file: 16 * MiB, total: 16 * MiB };
/** Drops items for good. Like the server, versions and links go with them. */
export function removeItems(state: State, ids: Set<string>) {
  state.files = state.files.filter((file) => !ids.has(file.id));
  state.folders = state.folders.filter((folder) => !ids.has(folder.id));
  state.shares = state.shares.filter((share) => !ids.has(share.targetId));
  for (const id of ids) {
    for (const version of state.versions.get(id) ?? [])
      state.blobs.delete(version.id);
    state.blobs.delete(id);
    state.versions.delete(id);
  }
}
const usedBytes = (state: State) =>
  [...state.blobs.values()].reduce((sum, b) => sum + b.byteLength, 0) +
  [...state.uploads.values()].reduce(
    (sum, u) => sum + (u.done ? 0 : u.total),
    0,
  );
export function assertRoom(state: State, sizes: number[]) {
  const limits = uploadLimits(state);
  if (sizes.some((size) => size > limits.file))
    throw new PreviewError(
      413,
      `Files here can be up to ${formatBytes(limits.file)}.`,
    );
  if (
    usedBytes(state) + sizes.reduce((sum, size) => sum + size, 0) >
    limits.total
  )
    throw new PreviewError(
      413,
      `Uploads here are limited to ${formatBytes(limits.total)} in total. Reset to clear them.`,
    );
}
export const signedInUser = (state: State) => {
  const user = state.users.find((u) => u.id === state.userId);
  if (!user) throw new PreviewError(401, "Sign in to the sample drive.");
  return user;
};
export const currentFirstRun = (state: State) =>
  state.userId ? (state.firstRuns.get(state.userId) ?? null) : null;
export const twoStepDue = (state: State) =>
  state.settings.requireTwoStep &&
  state.userId !== null &&
  !state.twoStep.has(state.userId);
export const requireUser = (state: State) => {
  const user = signedInUser(state);
  if (currentFirstRun(state) || twoStepDue(state))
    throw new PreviewError(401, "Sign in to the sample drive.");
  return user;
};
export const rootOf = (state: State, ownerId = requireUser(state).id) =>
  state.folders.find((f) => f.ownerUserId === ownerId && f.isFilesRoot)!;
export const folderOf = (state: State, id: string) => {
  const folder = state.folders.find((f) => f.id === id);
  if (!folder)
    throw new PreviewError(404, "Folder not found.", "FOLDER_NOT_FOUND");
  return folder;
};
export const fileOf = (state: State, id: string) => {
  const file = state.files.find((f) => f.id === id);
  if (!file) throw new PreviewError(404, "File not found.");
  return file;
};
export function within(
  state: State,
  folderId: string | null,
  ancestor: string,
): boolean {
  const visited = new Set<string>();
  while (folderId && !visited.has(folderId)) {
    if (folderId === ancestor) return true;
    visited.add(folderId);
    folderId = folderOf(state, folderId).parentId;
  }
  return false;
}
export function isDeleted(state: State, item: File | Folder): boolean {
  if (item.deletedAt) return true;
  let parent = "folderId" in item ? item.folderId : item.parentId;
  while (parent) {
    const folder = folderOf(state, parent);
    if (folder.deletedAt) return true;
    parent = folder.parentId;
  }
  return false;
}
export const pathOf = (state: State, folderId: string | null): string => {
  const names: string[] = [];
  let id = folderId;
  while (id) {
    const folder = folderOf(state, id);
    names.unshift(folder.isLockedRoot ? "Locked" : folder.name);
    id = folder.isLockedRoot ? null : folder.parentId;
  }
  return names.join(" / ");
};
export const assertContent = (file: File) => {
  if (file.contentMissing)
    throw new PreviewError(
      409,
      "This file's content is missing from storage. Upload the file again to repair it.",
      "FILE_CONTENT_MISSING",
    );
};
export const publicFile = (file: File) => {
  const {
    asset: _asset,
    thumbnailAsset: _thumbnail,
    favorite: _favorite,
    pinned: _pinned,
    ...data
  } = file;
  return { ...data, locked: file.locked ?? false };
};
export const publicFolder = (folder: Folder) => {
  const { favorite: _favorite, pinned: _pinned, ...data } = folder;
  return {
    ...data,
    locked: folder.locked ?? false,
    isLockedRoot: folder.isLockedRoot ?? false,
  };
};
export const folderHref = (folder: Folder) =>
  folder.isFilesRoot
    ? "/files"
    : folder.isLockedRoot
      ? "/locked"
      : `${folder.locked ? "/locked" : "/files"}/f/${folder.id}`;
/** Like the server, a file with no content leads to its folder. */
export const fileHref = (state: State, file: File) =>
  file.contentMissing && file.folderId
    ? `${folderHref(folderOf(state, file.folderId))}?show=${file.id}`
    : `${file.locked ? "/locked" : "/files"}/view/${file.id}`;
export const sizeOf = (state: State, folderId: string) =>
  state.files
    .filter((f) => !isDeleted(state, f) && within(state, f.folderId, folderId))
    .reduce((sum, f) => sum + f.sizeBytes, 0);
export function recentItem(
  state: State,
  item: File | Folder,
): RecentClientItem {
  const common = {
    id: item.id,
    name: item.name,
    deletedAt: item.deletedAt,
    isFavorite: item.favorite,
    storageMutationStatus: item.storageMutation?.status,
    storageMutationId: item.storageMutation?.id,
    at: item.updatedAt,
    lastAction: item.deletedAt ? ("trashed" as const) : ("opened" as const),
  };
  if ("mimeType" in item)
    return {
      ...common,
      kind: "file",
      href: fileHref(state, item),
      folderId: item.folderId,
      mimeType: item.mimeType,
      sizeBytes: item.sizeBytes,
      storageRevision: item.storageRevision ?? 0,
      contentMissing: item.contentMissing,
      locationLabel: pathOf(state, item.folderId),
    };
  return {
    ...common,
    kind: "folder",
    href: folderHref(item),
    parentId: item.parentId,
    color: item.color,
    locationLabel: pathOf(state, item.parentId),
  };
}

export function previewStatus(state: State, id: string) {
  const status = state.previewStates.get(id);
  if (status) return status;
  if (state.scenario === "busy") return "processing";
  return state.scenario === "error" ? "failed" : "ready";
}

export function assertFolderReadable(state: State, id: string) {
  if (state.recovering && id.endsWith("-photos"))
    throw new PreviewError(
      503,
      "The sample folder is waiting for recovery.",
      "STORAGE_RECOVERY_REQUIRED",
    );
}
