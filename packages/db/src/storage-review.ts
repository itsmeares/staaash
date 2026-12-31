import { createHash, randomUUID } from "node:crypto";
import path from "node:path";

import type { Updateable } from "kysely";

import { LOCKED_FOLDER_NAME } from "@staaash/config/file-names";
import { resolveUploadMimeType } from "@staaash/config/media-types";
import { normalizeTimeZone } from "@staaash/config/time-zone";

import { inChunks } from "./chunks";
import { type FolderTreeChange, folderTreeOf } from "./folder-tree-change";
import { type Db, getDb, type JsonValue, sql, toJson } from "./client";
import type { DB } from "./generated/database";
import {
  assertStorageFilesystemSupported,
  captureStorageNode,
  executeClaimedStorageMutation,
  holdsTreeFiles,
  inspectStorageNode,
  renameCanResume,
  recoverStorageMutationCleanup,
  storageKeyIsFree,
  type CapturedStorageNode,
  type StorageNodeReport,
} from "./storage-mutation-executor";
import {
  applyStorageMutationIntentMetadata,
  claimStorageMutation,
  findStorageMutation,
  hashStorageMutationRequest,
  prepareStorageMutation,
  STORAGE_MUTATION_CHUNK_SIZE,
  storagePathResourceKey,
  storageReviewOutcomeOf,
  USER_STORAGE_MUTATION_KINDS,
  type StorageMetadataOperation,
  type StorageMutationEntityInput,
  type RecoverableStorageMutationIntent,
  type StorageMutationRecord,
  type StorageMutationStepInput,
} from "./storage-mutations";
import { runStorageTransaction } from "./storage-transactions";

/*
 * A change that stopped for review ("recovery_required") gets a way out here.
 * Every choice runs through the journal: a separate keep change moves anything
 * in the way to an unused name and adds it to the person's drive, then the
 * stopped change is rewritten and resumes. Nothing is deleted except empty
 * folders, and execution checks every byte again right before it acts.
 */

export type StorageReviewChoice =
  | "finish"
  | "keep"
  | "undo"
  | "remove"
  | "retry";

export type StorageReviewGroup =
  /** The item is in both places and neither matches what was captured. */
  | "two_copies"
  /** The item is in neither place. */
  | "no_copy"
  /** The item is in one place but its bytes changed. */
  | "changed"
  /** Something sits where the change needs to write; it has one right answer. */
  | "in_the_way"
  /** A shortcut, special file or unsafe path; only the server can fix it. */
  | "unsafe"
  /** The saved plan itself is wrong. */
  | "broken"
  /** Another stopped change has to be fixed first. */
  | "waiting"
  /** Nothing on disk stops it any more. */
  | "clear";

export type StorageReviewPlaceState =
  | "matches"
  | "changed"
  | "missing"
  | "empty"
  | "unsafe";

export type StorageReviewPlace = {
  role: "new" | "old" | "leftover";
  label: string;
  state: StorageReviewPlaceState;
  isFolder: boolean;
  sizeBytes: string | null;
  fileCount: number | null;
  expectedSizeBytes: string | null;
  modifiedAt: string | null;
};

export type StorageReviewChoiceView = {
  id: StorageReviewChoice;
  /** The name a kept copy gets, when this choice keeps one. */
  copyName?: string;
  /** How many copies it keeps, when more than one. */
  copyCount?: number;
};

export type StorageReviewInspection = {
  checkedAt: string;
  /** A digest of what each place held; a choice names the one it answers. */
  seen: string;
  stepId: string | null;
  group: StorageReviewGroup;
  itemName: string | null;
  isFolder: boolean;
  places: StorageReviewPlace[];
  choices: StorageReviewChoiceView[];
  auto: StorageReviewChoice | null;
  unsafeReason?: string;
  /** Places found beyond the ones listed; the digest covers them all. */
  morePlaces?: number;
  waitingFor?: string;
  /** A choice needs more rows than one change can write yet. */
  tooBig?: boolean;
  /** Choices found too big on this same disk state; not offered again. */
  tooBigChoices?: StorageReviewChoice[];
  /** Keeping a file aside needs hard links, which this storage lacks. */
  noLinks?: boolean;
  error?: string;
};

export type StorageReviewKeptItem = {
  itemId: string;
  kind: "file" | "folder";
  name: string;
  keepMutationId: string;
};

export type StorageReviewFix = {
  /** Shared by the keep's write and the rewrite, so each finds its own. */
  id: string;
  choice: StorageReviewChoice;
  automatic: boolean;
  byUserId: string | null;
  at: string;
  group: StorageReviewGroup;
  guard: string;
  kept: StorageReviewKeptItem[];
  removedEmptyFolders: number;
};

export type StorageReviewRecord = {
  inspection?: StorageReviewInspection;
  fixes: StorageReviewFix[];
};

const MOVE_KINDS = new Set([
  "file_rename",
  "file_move",
  "file_trash",
  "file_restore",
  "folder_rename",
  "folder_move",
  "folder_trash",
  "folder_restore",
]);
const UPLOAD_KINDS = new Set(["upload_create", "upload_replace"]);
// Only deletes can skip a missing item. A publish without its file must not
// commit ready metadata, so it waits for Check again.
const SKIPPABLE_KINDS = new Set([
  "file_purge",
  "folder_purge",
  "derivative_purge",
  "archive_purge",
  "version_purge",
]);
const GENERATED_KINDS = new Set([
  "derivative_publish",
  "derivative_purge",
  "archive_publish",
  "archive_purge",
]);
const PARENT_KINDS = new Set(["batch_move", "clear_trash", "trash_retention"]);
const CLEANUP_ACTIONS = new Set([
  "delete_file",
  "delete_tree",
  "remove_empty_directory",
]);
const KEEP_KIND = "storage_review_keep";
const KEEP_KEY = "storage-review-keep";
const keepKeyPrefix = (mutationId: string) => `${KEEP_KEY}:${mutationId}:`;

// Only building the rows shows how many a refresh or removal needs.
class StorageReviewTooBigError extends Error {}

type Mutation = StorageMutationRecord;
type Step = Mutation["steps"][number];

export const readStorageReviewRecord = (
  value: unknown,
): StorageReviewRecord => {
  const record = value as Partial<StorageReviewRecord> | null;
  return {
    ...(record?.inspection ? { inspection: record.inspection } : {}),
    fixes: Array.isArray(record?.fixes) ? record.fixes : [],
  };
};

const stableId = (value: string) => {
  const hex = createHash("sha256").update(value).digest("hex").slice(0, 32);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20)}`;
};

const AREA_LABELS: Record<string, string> = {
  files: "Files",
  ".trash": "Trash",
  tmp: "Staging",
  derivatives: "Generated",
  archives: "Generated",
  versions: "Older versions",
};

/** A path the owner may see: the area and the item's own name, not its folders. */
export const storageReviewPlaceLabel = (storageKey: string) => {
  const parts = storageKey.split("/");
  const area = AREA_LABELS[parts[0] ?? ""] ?? parts[0] ?? "";
  const inside = ["files", ".trash", "versions"].includes(parts[0] ?? "")
    ? parts.slice(2)
    : parts.slice(1);
  if (inside.length === 0) return area;
  return inside.length === 1
    ? `${area} / ${inside[0]}`
    : `${area} / … / ${inside.at(-1)}`;
};

const TRASH_NAME =
  /^\d{4}-\d{2}-\d{2} \d{2}-\d{2}-\d{2}(?:\.\d+)? UTC - (.+) \(\d+\)$/;
const displayNameOf = (storageKey: string) => {
  const name = path.posix.basename(storageKey);
  return TRASH_NAME.exec(name)?.[1] ?? name;
};

const takeUtf8Bytes = (value: string, maxBytes: number) => {
  let result = "";
  for (const character of value) {
    if (Buffer.byteLength(result + character) > maxBytes) break;
    result += character;
  }
  return result;
};

/** Like the desktop app's conflict copies: "report (recovered, 2026-11-25 14-09).pdf". */
export const recoveredCopyName = (
  name: string,
  stamp: string,
  attempt: number,
  isFile: boolean,
) => {
  const dot = isFile ? name.lastIndexOf(".") : -1;
  let stem = dot > 0 ? name.slice(0, dot) : name;
  let extension = dot > 0 ? name.slice(dot) : "";
  const suffix = ` (recovered, ${stamp}${attempt > 1 ? ` ${attempt}` : ""})`;
  if (Buffer.byteLength(suffix + extension) >= 200) {
    stem = name;
    extension = "";
  }
  return `${takeUtf8Bytes(stem, 255 - Buffer.byteLength(suffix + extension))}${suffix}${extension}`;
};

const copyStamp = async (ownerUserId: string, at: Date) => {
  const [preference, settings] = await Promise.all([
    getDb()
      .selectFrom("UserPreference")
      .select("timeZone")
      .where("userId", "=", ownerUserId)
      .executeTakeFirst(),
    getDb()
      .selectFrom("SystemSettings")
      .select("timeZone")
      .where("id", "=", "singleton")
      .executeTakeFirst(),
  ]);
  const preferred = preference?.timeZone ?? "";
  const timeZone =
    normalizeTimeZone(preferred) === preferred
      ? preferred
      : normalizeTimeZone(settings?.timeZone);
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-CA", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    })
      .formatToParts(at)
      .map((part) => [part.type, part.value]),
  );
  return `${parts.year}-${parts.month}-${parts.day} ${parts.hour}-${parts.minute}`;
};

type DriveFolder = { id: string; storageRevision: number };

const findDriveFolder = async (
  ownerUserId: string,
  storageId: string,
  folderKey: string,
): Promise<DriveFolder | null> => {
  const rootKey = `files/${storageId}`;
  if (folderKey !== rootKey && !folderKey.startsWith(`${rootKey}/`)) {
    return null;
  }
  let folder = await getDb()
    .selectFrom("Folder")
    .select(["id", "storageRevision"])
    .where("ownerUserId", "=", ownerUserId)
    .where("isFilesRoot", "=", true)
    .where("deletedAt", "is", null)
    .executeTakeFirst();
  const names =
    folderKey === rootKey ? [] : folderKey.slice(rootKey.length + 1).split("/");
  for (const name of names) {
    if (!folder) return null;
    folder = await getDb()
      .selectFrom("Folder")
      .select(["id", "storageRevision"])
      .where("ownerUserId", "=", ownerUserId)
      .where("parentId", "=", folder.id)
      .where("name", "=", name)
      .where("deletedAt", "is", null)
      .executeTakeFirst();
  }
  return folder ?? null;
};

const nameTakenInFolder = async (
  folderId: string,
  name: string,
  ignoresCase: boolean,
) => {
  const isTaken = (column: "originalName" | "name") =>
    ignoresCase
      ? sql<boolean>`lower(upper(${sql.ref(column)})) = lower(upper(${name}))`
      : sql<boolean>`${sql.ref(column)} = ${name}`;
  const [file, folder] = await Promise.all([
    getDb()
      .selectFrom("File")
      .select("id")
      .where("folderId", "=", folderId)
      .where(isTaken("originalName"))
      .where("deletedAt", "is", null)
      .limit(1)
      .executeTakeFirst(),
    getDb()
      .selectFrom("Folder")
      .select("id")
      .where("parentId", "=", folderId)
      .where(isTaken("name"))
      .where("deletedAt", "is", null)
      .limit(1)
      .executeTakeFirst(),
  ]);
  return Boolean(file || folder);
};

// Linux PATH_MAX is 4096 bytes including the terminating NUL.
const MAX_PATH_BYTES = 4095;

type CopyPlace = {
  key: string;
  name: string;
  folder: DriveFolder | null;
};

type ReviewContext = {
  mutation: Mutation;
  filesRoot: string;
  storageId: string;
  ignoresCase: boolean;
  hardLinks: boolean;
  stamp: string;
  takenKeys: Set<string>;
};

const isInDrive = (context: ReviewContext, storageKey: string) =>
  storageKey.startsWith(`files/${context.storageId}/`);

/**
 * Next to where the copy was found when that is in the person's drive, else
 * next to the item's other place, else at the top of the drive. Generated
 * output stays where it was, renamed, since it is not the person's file.
 */
const pickCopyPlace = async (
  context: ReviewContext,
  foundKey: string,
  otherKey: string | null,
  name: string,
  isFile: boolean,
  innerBytes: number,
): Promise<CopyPlace | null> => {
  const generated = GENERATED_KINDS.has(context.mutation.kind);
  for (const parentKey of copyParents(context, foundKey, otherKey)) {
    const folder = generated
      ? null
      : await findDriveFolder(
          context.mutation.ownerUserId,
          context.storageId,
          parentKey,
        );
    if (!folder && !generated) continue;
    const place = await freeCopyPlace(
      context,
      parentKey,
      folder,
      name,
      isFile,
      innerBytes,
    );
    if (place) return place;
  }
  return null;
};

const copyParents = (
  context: ReviewContext,
  foundKey: string,
  otherKey: string | null,
) => {
  if (GENERATED_KINDS.has(context.mutation.kind)) {
    return [path.posix.dirname(foundKey)];
  }
  const inDrive = [foundKey, otherKey].filter((key): key is string =>
    Boolean(key && isInDrive(context, key)),
  );
  return [
    ...new Set([
      ...inDrive.map((key) => path.posix.dirname(key)),
      `files/${context.storageId}`,
    ]),
  ];
};

const copyNameTaken = async (
  context: ReviewContext,
  key: string,
  folder: DriveFolder | null,
  copyName: string,
) =>
  context.takenKeys.has(key.toLowerCase()) ||
  !(await storageKeyIsFree(context.filesRoot, key)) ||
  Boolean(
    folder &&
    (await nameTakenInFolder(folder.id, copyName, context.ignoresCase)),
  );

const freeCopyPlace = async (
  context: ReviewContext,
  parentKey: string,
  folder: DriveFolder | null,
  name: string,
  isFile: boolean,
  innerBytes: number,
): Promise<CopyPlace | null> => {
  for (let attempt = 1; attempt <= 100; attempt += 1) {
    const copyName = recoveredCopyName(name, context.stamp, attempt, isFile);
    const key = `${parentKey}/${copyName}`;
    // The deepest file inside must fit too; a shallower parent is tried next.
    const longest =
      Buffer.byteLength(path.resolve(context.filesRoot, key)) +
      (innerBytes ? innerBytes + 1 : 0);
    if (longest > MAX_PATH_BYTES) return null;
    if (await copyNameTaken(context, key, folder, copyName)) continue;
    context.takenKeys.add(key.toLowerCase());
    return { key, name: copyName, folder };
  }
  return null;
};

type Obstacle = {
  key: string;
  drop: boolean;
  isFolder: boolean;
  /** Rows a copy of it adds to the drive. */
  rows: number;
  place: CopyPlace | null;
};

type Rewrite =
  | { type: "resume" }
  | { type: "accept" }
  | { type: "refresh"; itemKey: string }
  | { type: "undo"; itemKey: string | null; refresh: boolean }
  | { type: "remove" }
  | { type: "drop_item" }
  | { type: "skip" };

type ReviewPlan = { obstacles: Obstacle[]; rewrite: Rewrite };

type Inspected = {
  inspection: StorageReviewInspection;
  plans: Partial<Record<StorageReviewChoice, ReviewPlan>>;
  step: Step | null;
  resetStepIds: string[];
};

const forwardSteps = (mutation: Mutation) =>
  mutation.steps.filter((step) => !CLEANUP_ACTIONS.has(step.action));
const cleanupSteps = (mutation: Mutation) =>
  mutation.steps.filter((step) => CLEANUP_ACTIONS.has(step.action));

const existsAt = async (context: ReviewContext, storageKey: string | null) =>
  Boolean(storageKey) &&
  !(await storageKeyIsFree(context.filesRoot, storageKey!).catch(() => true));

// A later step moves this step's target on or removes it, as an Undo or a
// staged publish does, so its being gone is the plan, not a rollback.
const takenOnLater = (steps: Step[], index: number) => {
  const key = steps[index]!.targetKey;
  return steps
    .slice(index + 1)
    .some(
      (later) =>
        later.sourceKey === key ||
        (later.action === "remove_empty_tree" && later.targetKey === key),
    );
};

/**
 * The first forward step whose bytes are not where the journal says, and every
 * applied step a rollback already reversed. Those go back to pending, so a
 * resumed change never commits metadata for bytes that moved back.
 */
const findForwardStop = async (context: ReviewContext) => {
  let stop: Step | null = null;
  const reset: string[] = [];
  const steps = forwardSteps(context.mutation);
  for (const [index, step] of steps.entries()) {
    if (step.status !== "applied") {
      stop ??= step;
      continue;
    }
    const moved = step.action === "rename" || step.action === "set_aside";
    if (!moved && step.action !== "mkdir") continue;
    if (await existsAt(context, step.targetKey)) continue;
    if (takenOnLater(steps, index)) continue;
    reset.push(step.id);
    stop ??= step;
  }
  return { stop, reset };
};

// An account delete moves whole folders and writes no rows, so before it
// commits it can always be put back and planned again.
const canUndo = (mutation: Mutation) =>
  (USER_STORAGE_MUTATION_KINDS.has(mutation.kind) ||
    mutation.kind === "account_delete") &&
  !UPLOAD_KINDS.has(mutation.kind) &&
  mutation.parentId === null &&
  storageReviewOutcomeOf(mutation.intentJson) !== "undone" &&
  !mutation.metadataCommittedAt &&
  mutation.metadataOperationsApplied === 0;

// The device and inode tell a replaced file from one edited in place. They
// only go into the digest, never to the page.
type SeenPlace = StorageReviewPlace & { identity?: string };

const placeOf = (
  role: StorageReviewPlace["role"],
  storageKey: string,
  report: StorageNodeReport,
  state: StorageReviewPlaceState,
  step: Step | null,
): SeenPlace => ({
  ...("identity" in report ? { identity: report.identity } : {}),
  role,
  label: storageReviewPlaceLabel(storageKey),
  state,
  isFolder:
    report.state === "directory" || step?.expectedNodeType === "directory",
  sizeBytes: "sizeBytes" in report ? String(report.sizeBytes) : null,
  fileCount: "fileCount" in report ? report.fileCount : null,
  expectedSizeBytes:
    step?.expectedSizeBytes != null ? String(step.expectedSizeBytes) : null,
  modifiedAt: "modifiedAt" in report ? report.modifiedAt.toISOString() : null,
});

const stateOf = (
  report: StorageNodeReport,
  otherHasIt: boolean,
): StorageReviewPlaceState => {
  if (report.state === "missing") return otherHasIt ? "empty" : "missing";
  if (report.state === "unsafe") return "unsafe";
  return report.matches === false ? "changed" : "matches";
};

const present = (report: StorageNodeReport) =>
  report.state === "file" || report.state === "directory";

type ItemEntity = Mutation["entities"][number];

const jsonOf = (value: unknown) =>
  (value && typeof value === "object" ? value : {}) as Record<string, unknown>;

/** The entity a rename step moves: the file at its source, or the top folder. */
const itemEntityOf = (mutation: Mutation, step: Step) => {
  if (step.expectedNodeType === "file") {
    return mutation.entities.find(
      (entity) =>
        entity.entityType === "file" &&
        jsonOf(entity.beforeJson).storageKey === step.sourceKey,
    );
  }
  // Guard entities (same revision before and after) only lock a folder, such
  // as the destination, and folders a Keep added sit inside the item; neither
  // is the item that moves.
  const folders = mutation.entities.filter(
    (entity) =>
      entity.entityType === "folder" &&
      entity.preRevision !== -1 &&
      entity.preRevision !== entity.postRevision,
  );
  const ids = new Set(folders.map((entity) => entity.entityId));
  return folders.find((entity) => {
    const parentId = jsonOf(entity.beforeJson).parentId;
    return typeof parentId !== "string" || !ids.has(parentId);
  });
};

const operationsOf = (mutation: Mutation) =>
  ((mutation.intentJson as { metadataOperations?: unknown })
    ?.metadataOperations ?? []) as StorageMetadataOperation[];

const createdFileOpOf = (mutation: Mutation, storageKey: string | null) =>
  operationsOf(mutation).find(
    (operation) =>
      operation.action === "create_file" &&
      operation.data.storageKey === storageKey,
  ) as Extract<StorageMetadataOperation, { action: "create_file" }> | undefined;

const itemNameOf = (mutation: Mutation, step: Step) => {
  const created = createdFileOpOf(mutation, step.targetKey);
  if (created) return created.data.originalName;
  const entity = itemEntityOf(mutation, step);
  const name = jsonOf(entity?.beforeJson).name;
  if (typeof name === "string" && name) return name;
  return displayNameOf(step.targetKey ?? step.sourceKey ?? "");
};

const obstacleFor = async (
  context: ReviewContext,
  key: string,
  report: StorageNodeReport,
  otherKey: string | null,
  name: string,
): Promise<Obstacle> => {
  const isFolder = report.state === "directory";
  const drop = isFolder && "onlyFolders" in report && report.onlyFolders;
  const place = drop
    ? null
    : await pickCopyPlace(
        context,
        key,
        otherKey,
        name,
        !isFolder,
        "deepestBytes" in report ? report.deepestBytes : 0,
      );
  return {
    key,
    drop,
    isFolder,
    // Generated output is set aside outside the drive and adds no rows.
    rows:
      "entryCount" in report && (!place || place.folder)
        ? report.entryCount
        : 0,
    place,
  };
};

const choiceView = (
  id: StorageReviewChoice,
  plan: ReviewPlan,
): StorageReviewChoiceView => {
  const kept = plan.obstacles.filter((obstacle) => obstacle.place);
  return {
    id,
    ...(kept.length === 1 ? { copyName: kept[0]!.place!.name } : {}),
    ...(kept.length > 1 ? { copyCount: kept.length } : {}),
  };
};

// One keep change adds every copy at once, so their rows count together, the
// same limit `buildKeepPlan` applies.
const tooBigToKeep = (plan: ReviewPlan) => {
  const kept = plan.obstacles.filter((obstacle) => !obstacle.drop);
  return (
    kept.some((obstacle) => !obstacle.place) ||
    kept.reduce((rows, obstacle) => rows + obstacle.rows, 0) >
      STORAGE_MUTATION_CHUNK_SIZE
  );
};

const SHOWN_PLACES = 10;

type InspectionBase = Omit<
  StorageReviewInspection,
  | "checkedAt"
  | "seen"
  | "choices"
  | "auto"
  | "places"
  | "morePlaces"
  | "tooBigChoices"
> & {
  auto?: StorageReviewChoice | null;
  places: SeenPlace[];
};

// A file is set aside by link then unlink; a folder by a rename that cannot
// replace anything that holds bytes.
const setsFileAside = (plan: ReviewPlan) =>
  plan.obstacles.some((obstacle) => !obstacle.drop && !obstacle.isFolder);

const finishInspection = (
  context: Pick<ReviewContext, "mutation"> & { hardLinks?: boolean },
  base: InspectionBase,
  plans: Partial<Record<StorageReviewChoice, ReviewPlan>>,
): Pick<Inspected, "inspection" | "plans"> => {
  const usable: Partial<Record<StorageReviewChoice, ReviewPlan>> = {};
  let tooBig = false;
  let noLinks = false;
  for (const [id, plan] of Object.entries(plans) as Array<
    [StorageReviewChoice, ReviewPlan]
  >) {
    if (tooBigToKeep(plan)) tooBig = true;
    else if (context.hardLinks === false && setsFileAside(plan)) noLinks = true;
    else usable[id] = plan;
  }
  // Resuming past something in the way could delete it (a quarantine cleanup
  // removes its whole folder), so Check again only re-checks then.
  if (base.group !== "in_the_way") {
    usable.retry = { obstacles: [], rewrite: { type: "resume" } };
  }
  const auto =
    base.auto && usable[base.auto] && context.mutation.kind !== KEEP_KIND
      ? base.auto
      : null;
  return {
    inspection: {
      ...base,
      places: base.places
        .slice(0, SHOWN_PLACES)
        .map(({ identity: _identity, ...place }) => place),
      ...(base.places.length > SHOWN_PLACES
        ? { morePlaces: base.places.length - SHOWN_PLACES }
        : {}),
      checkedAt: new Date().toISOString(),
      seen: createHash("sha256")
        .update(JSON.stringify([base.stepId, base.group, base.places]))
        .digest("base64url"),
      auto,
      ...(tooBig ? { tooBig } : {}),
      ...(noLinks ? { noLinks } : {}),
      choices: (Object.keys(usable) as StorageReviewChoice[]).map((id) =>
        choiceView(id, usable[id]!),
      ),
    },
    plans: usable,
  };
};

/** Whether every rename this change already made still holds what it moved. */
const movedAsCaptured = async (
  { mutation, filesRoot }: ReviewContext,
  stopped: Step,
) => {
  for (const moved of mutation.steps) {
    if (
      moved.id === stopped.id ||
      moved.action !== "rename" ||
      moved.status !== "applied" ||
      !moved.targetKey
    ) {
      continue;
    }
    const report = await inspectStorageNode(filesRoot, moved.targetKey, moved);
    if (!("matches" in report && report.matches)) return false;
  }
  return true;
};

// fallow-ignore-next-line complexity
const inspectRename = async (context: ReviewContext, step: Step) => {
  const { mutation } = context;
  const name = itemNameOf(mutation, step);
  const isFolder = step.expectedNodeType === "directory";
  const base = { stepId: step.id, itemName: name, isFolder };
  if (!step.sourceKey || !step.targetKey) {
    return finishInspection(
      context,
      { ...base, group: "broken", places: [] },
      {},
    );
  }
  const tree = folderTreeOf(mutation.intentJson);
  const look = async (key: string) => {
    const report = await inspectStorageNode(context.filesRoot, key, step);
    // The note says nothing about the files inside, so the folder it moves is
    // the one that holds files the drive knows.
    return tree && !tree.deletes && report.state === "directory"
      ? {
          ...report,
          matches: await holdsTreeFiles(context.filesRoot, tree, key),
        }
      : report;
  };
  const [source, target] = await Promise.all([
    look(step.sourceKey),
    look(step.targetKey),
  ]);
  const places = [
    placeOf(
      "new",
      step.targetKey,
      target,
      stateOf(target, present(source)),
      step,
    ),
    placeOf(
      "old",
      step.sourceKey,
      source,
      stateOf(source, present(target)),
      step,
    ),
  ];
  const withPlaces = { ...base, places };
  if (source.state === "unsafe" || target.state === "unsafe") {
    return finishInspection(
      context,
      {
        ...withPlaces,
        group: "unsafe",
        unsafeReason:
          source.state === "unsafe"
            ? source.reason
            : (target as { reason: string }).reason,
      },
      {},
    );
  }
  if (!step.expectedChecksum && !step.treeManifestDigest && !tree) {
    return finishInspection(context, { ...withPlaces, group: "broken" }, {});
  }
  // Keeping a changed item rewrites its rows; a change without rows can
  // only be undone, and only while every folder it moved can go back as
  // captured.
  const refreshable = mutation.entities.length > 0;
  const undoable =
    canUndo(mutation) &&
    (refreshable || (await movedAsCaptured(context, step)));
  // A folder where the file was, or a file where the folder was, is not
  // the item changed: only the server can sort that out.
  const fits = (report: StorageNodeReport) =>
    report.state === (isFolder ? "directory" : "file");
  if (!present(source) && !present(target)) {
    return finishInspection(
      context,
      { ...withPlaces, group: "no_copy" },
      noCopyPlans(mutation),
    );
  }
  // One entry under both names: a set-aside stopped between link and unlink,
  // or a case-only rename. Two hard links to one file are neither.
  if (
    "identity" in source &&
    "identity" in target &&
    source.identity === target.identity &&
    (step.action === "set_aside"
      ? source.state === "file"
      : await renameCanResume(context.filesRoot, step))
  ) {
    return clearInspection(context, withPlaces);
  }
  if (!present(source) || !present(target)) {
    const [itemKey, report] = present(target)
      ? [step.targetKey, target]
      : [step.sourceKey, source];
    if (
      ("matches" in report && report.matches) ||
      // Still in the old place, whatever is in the folder moves with it.
      (tree && fits(report) && report === source)
    ) {
      return clearInspection(context, withPlaces);
    }
    return finishInspection(
      context,
      { ...withPlaces, group: "changed" },
      fits(report)
        ? {
            // What was added to a folder on its way out is never deleted.
            ...(refreshable && !tree?.deletes
              ? {
                  keep: {
                    obstacles: [],
                    rewrite: tree
                      ? { type: "accept" }
                      : { type: "refresh", itemKey },
                  },
                }
              : {}),
            // Without rows, Undo moves the changed item back under its old
            // fingerprint, which the executor then rejects.
            ...(undoable && (refreshable || itemKey !== step.targetKey)
              ? {
                  undo: {
                    obstacles: [],
                    rewrite: {
                      type: "undo",
                      itemKey,
                      refresh: refreshable && !tree,
                    },
                  },
                }
              : {}),
          }
        : {},
    );
  }
  const sourceMatches = "matches" in source && source.matches === true;
  const targetMatches = "matches" in target && target.matches === true;
  // The side that matches is the item; the other is in the way. When both
  // match, the bytes are the same either way: the new place is the item and
  // the old one is kept as a copy.
  // Neither place of a folder may hold a known file. Then nothing has moved
  // yet as far as anybody can tell, and the folder in the old place still goes.
  if (targetMatches || sourceMatches || (tree && fits(source))) {
    const [itemKey, otherKey, otherReport] = targetMatches
      ? [step.targetKey, step.sourceKey, source]
      : [step.sourceKey, step.targetKey, target];
    return finishInspection(
      context,
      {
        ...withPlaces,
        group: "in_the_way",
        auto: targetMatches || sourceMatches ? "finish" : null,
      },
      {
        finish: {
          obstacles: [
            await obstacleFor(context, otherKey, otherReport, itemKey, name),
          ],
          rewrite: { type: "resume" },
        },
      },
    );
  }
  return finishInspection(
    context,
    { ...withPlaces, group: "two_copies" },
    {
      ...(fits(target) && refreshable
        ? {
            finish: {
              obstacles: [
                await obstacleFor(
                  context,
                  step.sourceKey,
                  source,
                  step.targetKey,
                  name,
                ),
              ],
              rewrite: tree
                ? { type: "accept" }
                : { type: "refresh", itemKey: step.targetKey },
            },
          }
        : {}),
      ...(undoable && refreshable && fits(source)
        ? {
            undo: {
              obstacles: [
                await obstacleFor(
                  context,
                  step.targetKey,
                  target,
                  step.sourceKey,
                  name,
                ),
              ],
              rewrite: { type: "undo", itemKey: step.sourceKey, refresh: true },
            },
          }
        : {}),
    },
  );
};

const clearInspection = (
  context: ReviewContext,
  base: Omit<InspectionBase, "group" | "auto">,
) => finishInspection(context, { ...base, group: "clear", auto: "retry" }, {});

const noCopyPlans = (
  mutation: Mutation,
): Partial<Record<StorageReviewChoice, ReviewPlan>> => {
  if (SKIPPABLE_KINDS.has(mutation.kind)) {
    return { finish: { obstacles: [], rewrite: { type: "skip" } } };
  }
  if (MOVE_KINDS.has(mutation.kind)) {
    return { remove: { obstacles: [], rewrite: { type: "remove" } } };
  }
  if (mutation.kind === "upload_create") {
    const files = forwardSteps(mutation).length;
    return {
      remove: {
        obstacles: [],
        rewrite:
          files > 1
            ? { type: "drop_item" }
            : { type: "undo", itemKey: null, refresh: false },
      },
    };
  }
  if (mutation.kind === "upload_replace") {
    return {
      remove: {
        obstacles: [],
        rewrite: { type: "undo", itemKey: null, refresh: false },
      },
    };
  }
  return {};
};

/** A step that writes a new node: something already there is in the way. */
const inspectTargetOnly = async (
  context: ReviewContext,
  step: Step,
  role: StorageReviewPlace["role"],
  otherKey: string | null,
) => {
  const key = step.targetKey ?? step.sourceKey;
  // Bytes in a quarantine or staging path are named after where they came from.
  const name = displayNameOf(otherKey ?? key ?? "");
  const base = {
    stepId: step.id,
    itemName: key ? name : null,
    isFolder: step.expectedNodeType === "directory",
  };
  if (!key) {
    return finishInspection(
      context,
      { ...base, group: "broken", places: [] },
      {},
    );
  }
  const report = await inspectStorageNode(
    context.filesRoot,
    key,
    step.expectedChecksum || step.treeManifestDigest ? step : null,
  );
  const places = [placeOf(role, key, report, stateOf(report, false), step)];
  if (report.state === "missing") {
    return clearInspection(context, { ...base, places });
  }
  if (report.state === "unsafe") {
    return finishInspection(
      context,
      { ...base, places, group: "unsafe", unsafeReason: report.reason },
      {},
    );
  }
  if (report.matches === true) {
    return clearInspection(context, { ...base, places });
  }
  return finishInspection(
    context,
    { ...base, places, group: "in_the_way", auto: "finish" },
    {
      finish: {
        obstacles: [await obstacleFor(context, key, report, otherKey, name)],
        rewrite: { type: "resume" },
      },
    },
  );
};

// A cleanup key a forward rename filled is that item's old place; a copy
// found there belongs next to where the item came from.
const originOf = (mutation: Mutation, storageKey: string) =>
  forwardSteps(mutation).find(
    (step) => step.action === "rename" && step.targetKey === storageKey,
  )?.sourceKey ?? null;

const inspectLegacyResidue = async (context: ReviewContext) => {
  const obstacles: Obstacle[] = [];
  const places: SeenPlace[] = [];
  for (const step of cleanupSteps(context.mutation)) {
    if (step.status === "applied" || !step.targetKey) continue;
    const report = await inspectStorageNode(context.filesRoot, step.targetKey);
    if (report.state === "missing") continue;
    places.push(placeOf("leftover", step.targetKey, report, "changed", step));
    if (report.state === "unsafe") {
      return finishInspection(
        context,
        {
          stepId: step.id,
          itemName: displayNameOf(step.targetKey),
          isFolder: false,
          places,
          group: "unsafe",
          unsafeReason: report.reason,
        },
        {},
      );
    }
    obstacles.push(
      await obstacleFor(
        context,
        step.targetKey,
        report,
        null,
        displayNameOf(step.targetKey),
      ),
    );
  }
  const base = {
    stepId: null,
    itemName: places[0] ? displayNameOf(places[0].label) : null,
    isFolder: false,
    places,
  };
  if (obstacles.length === 0) return clearInspection(context, base);
  return finishInspection(
    context,
    { ...base, group: "in_the_way", auto: "finish" },
    { finish: { obstacles, rewrite: { type: "resume" } } },
  );
};

/** For a change that stopped at no item in particular. */
const NO_ITEM = { stepId: null, itemName: null, isFolder: false, places: [] };

const inspectParent = async (context: ReviewContext) => {
  const child = await getDb()
    .selectFrom("StorageMutation")
    .select("id")
    .where("parentId", "=", context.mutation.id)
    .where("status", "=", "recovery_required")
    .limit(1)
    .executeTakeFirst();
  if (!child) return clearInspection(context, NO_ITEM);
  return finishInspection(
    context,
    { ...NO_ITEM, group: "waiting", waitingFor: child.id },
    {},
  );
};

const inspectStop = async (context: ReviewContext) => {
  const { mutation } = context;
  if (PARENT_KINDS.has(mutation.kind)) {
    return { ...(await inspectParent(context)), step: null, resetStepIds: [] };
  }
  if (mutation.kind === "legacy_recovery") {
    return {
      ...(await inspectLegacyResidue(context)),
      step: null,
      resetStepIds: [],
    };
  }
  if (mutation.metadataCommittedAt) {
    const step =
      cleanupSteps(mutation).find(
        (candidate) => candidate.status !== "applied",
      ) ?? null;
    if (!step) {
      return {
        ...clearInspection(context, NO_ITEM),
        step,
        resetStepIds: [],
      };
    }
    return {
      ...(await inspectTargetOnly(
        context,
        step,
        "leftover",
        originOf(mutation, step.targetKey ?? ""),
      )),
      step,
      resetStepIds: [],
    };
  }
  const { stop, reset } = await findForwardStop(context);
  if (!stop) {
    const plans: Partial<Record<StorageReviewChoice, ReviewPlan>> = canUndo(
      mutation,
    )
      ? {
          undo: {
            obstacles: [],
            rewrite: { type: "undo", itemKey: null, refresh: false },
          },
        }
      : {};
    return {
      ...finishInspection(
        context,
        {
          ...NO_ITEM,
          group: "broken",
        },
        plans,
      ),
      step: null,
      resetStepIds: reset,
    };
  }
  const inspected =
    stop.action === "rename" || stop.action === "set_aside"
      ? await inspectRename(context, stop)
      : await inspectTargetOnly(context, stop, "new", null);
  return { ...inspected, step: stop, resetStepIds: reset };
};

const createContext = async (
  mutation: Mutation,
  filesRoot: string,
): Promise<ReviewContext> => {
  const [owner, traits] = await Promise.all([
    getDb()
      .selectFrom("User")
      .select("storageId")
      .where("id", "=", mutation.ownerUserId)
      .executeTakeFirstOrThrow(),
    assertStorageFilesystemSupported(filesRoot),
  ]);
  return {
    mutation,
    filesRoot,
    storageId: owner.storageId,
    ignoresCase: traits.ignoresCase,
    hardLinks: traits.hardLinks,
    stamp: await copyStamp(
      mutation.ownerUserId,
      mutation.recoveryRequiredAt ?? mutation.createdAt,
    ),
    takenKeys: new Set(),
  };
};

const dropTooBig = (
  inspection: StorageReviewInspection,
  tooBigChoices: StorageReviewChoice[],
): StorageReviewInspection =>
  tooBigChoices.length
    ? {
        ...inspection,
        tooBig: true,
        tooBigChoices,
        choices: inspection.choices.filter(
          (item) => !tooBigChoices.includes(item.id),
        ),
      }
    : inspection;

// A choice found too big stays off while the disk is as it was: only building
// its rows shows the size, so a new check alone would offer it again.
const withoutTooBig = (mutation: Mutation, inspected: Inspected): Inspected => {
  const prior = readStorageReviewRecord(mutation.reviewJson).inspection;
  const dropped =
    prior?.seen === inspected.inspection.seen ? prior.tooBigChoices : undefined;
  if (!dropped?.length) return inspected;
  const plans = { ...inspected.plans };
  for (const choice of dropped) delete plans[choice];
  return {
    ...inspected,
    plans,
    inspection: dropTooBig(inspected.inspection, dropped),
  };
};

// A check that cannot run, even the disk probe on a full volume, still shows
// the change, with only Check again to offer.
const inspectMutation = async (
  mutation: Mutation,
  filesRoot: string,
): Promise<Inspected> => {
  try {
    return withoutTooBig(
      mutation,
      await inspectStop(await createContext(mutation, filesRoot)),
    );
  } catch (error) {
    return {
      ...finishInspection(
        { mutation },
        {
          ...NO_ITEM,
          group: "broken",
          error: error instanceof Error ? error.message : "Unknown error.",
        },
        {},
      ),
      step: null,
      resetStepIds: [],
    };
  }
};

// Only the inspection, merged under the row lock: a fix recorded while the
// disk was being checked stays, and so does a choice another request found
// too big on the same disk state. Returns what was saved.
const saveInspection = (
  mutationId: string,
  inspection: StorageReviewInspection,
) =>
  runStorageTransaction(async (tx) => {
    const [row] = (
      await sql<{ reviewJson: JsonValue }>`
      SELECT "reviewJson" FROM "StorageMutation"
      WHERE id = ${mutationId} AND status = 'recovery_required'
      FOR UPDATE`.execute(tx)
    ).rows;
    if (!row) return inspection;
    const record = readStorageReviewRecord(row.reviewJson);
    const prior = record.inspection;
    const saved = dropTooBig(inspection, [
      ...new Set([
        ...(prior?.seen === inspection.seen ? (prior.tooBigChoices ?? []) : []),
        ...(inspection.tooBigChoices ?? []),
      ]),
    ]);
    await tx
      .updateTable("StorageMutation")
      .set({
        reviewJson: toJson({ ...record, inspection: saved }),
      })
      .where("id", "=", mutationId)
      .returning("id")
      .executeTakeFirstOrThrow();
    return saved;
  });

/** Checks a stopped change on disk again and saves what it found. */
export const refreshStorageReviewInspection = async ({
  mutationId,
  filesRoot,
}: {
  mutationId: string;
  filesRoot: string;
}) => {
  const mutation = await findStorageMutation(mutationId);
  if (mutation?.status !== "recovery_required") return null;
  const { inspection } = await inspectMutation(mutation, filesRoot);
  return saveInspection(mutationId, inspection);
};

export const storageReviewInspectionIsCurrent = (mutation: {
  recoveryRequiredAt: Date | null;
  reviewJson: unknown;
}) => {
  const checkedAt = readStorageReviewRecord(mutation.reviewJson).inspection
    ?.checkedAt;
  return Boolean(
    checkedAt &&
    mutation.recoveryRequiredAt &&
    new Date(checkedAt) >= mutation.recoveryRequiredAt,
  );
};

const unfinishedKeepOf = (mutationId: string, client: Db = getDb()) =>
  client
    .selectFrom("StorageMutation")
    .select(["id", "status"])
    .where("kind", "=", KEEP_KIND)
    .where(
      sql<boolean>`starts_with("idempotencyKey", ${keepKeyPrefix(mutationId)})`,
    )
    .where("status", "not in", ["succeeded", "aborted"])
    .limit(1)
    .executeTakeFirst();

type KeepPlan = {
  input: Parameters<typeof prepareStorageMutation>[0];
  kept: Array<Omit<StorageReviewKeptItem, "keepMutationId">>;
  removedEmptyFolders: number;
};

const mimeTypeFor = (name: string) => resolveUploadMimeType("", name);

type FoundContent = { sizeBytes: bigint; checksum: string };

/** A new row for a file or folder found on disk. `content` is null for a folder. */
const newItemRow = (
  item: {
    id: string;
    ownerUserId: string;
    parentId: string;
    name: string;
    storageKey: string;
  },
  content: FoundContent | null,
): {
  operation: StorageMetadataOperation;
  entity: StorageMutationEntityInput;
} => {
  const { id, ownerUserId, parentId, name, storageKey } = item;
  return {
    operation: content
      ? {
          action: "create_file",
          data: {
            id,
            ownerUserId,
            folderId: parentId,
            originalName: name,
            storageKey,
            mimeType: mimeTypeFor(name),
            sizeBytes: String(content.sizeBytes),
            contentChecksum: content.checksum,
          },
        }
      : {
          action: "create_folder",
          data: { id, ownerUserId, parentId, name },
        },
    entity: {
      entityType: content ? "file" : "folder",
      entityId: id,
      preRevision: -1,
      postRevision: 0,
      beforeJson: null,
      afterJson: { storageKey },
    },
  };
};

const keptRows = (
  owner: { id: string; mutationId: string; sequence: number },
  place: CopyPlace,
  captured: CapturedStorageNode,
) => {
  const idFor = (relative: string) =>
    stableId(`${owner.mutationId}:${owner.sequence}:${place.key}:${relative}`);
  const operations: StorageMetadataOperation[] = [];
  const entities: StorageMutationEntityInput[] = [];
  const add = (
    relative: string,
    parentId: string,
    name: string,
    content: FoundContent | null,
  ) => {
    const row = newItemRow(
      {
        id: idFor(relative),
        ownerUserId: owner.id,
        parentId,
        name,
        storageKey: relative ? `${place.key}/${relative}` : place.key,
      },
      content,
    );
    operations.push(row.operation);
    entities.push(row.entity);
  };
  add(
    "",
    place.folder!.id,
    place.name,
    captured.type === "file" ? captured : null,
  );
  if (captured.type !== "file")
    for (const entry of captured.entries) {
      const parent = path.posix.dirname(entry.relativeKey);
      add(
        entry.relativeKey,
        idFor(parent === "." ? "" : parent),
        path.posix.basename(entry.relativeKey),
        entry.kind === "directory" ? null : entry,
      );
    }
  return { operations, entities, rootId: idFor("") };
};

const buildKeepPlan = async (
  context: ReviewContext,
  obstacles: Obstacle[],
  sequence: number,
): Promise<KeepPlan | null> => {
  if (obstacles.length === 0) return null;
  const { mutation } = context;
  const steps: StorageMutationStepInput[] = [];
  const operations: StorageMetadataOperation[] = [];
  const entities: StorageMutationEntityInput[] = [];
  const kept: KeepPlan["kept"] = [];
  const guards = new Map<string, number>();
  const resourceKeys: string[] = [];
  const lock = (storageKey: string) =>
    resourceKeys.push(storagePathResourceKey(mutation.ownerUserId, storageKey));
  for (const obstacle of obstacles) {
    lock(obstacle.key);
    if (obstacle.drop) {
      steps.push({ action: "remove_empty_tree", targetKey: obstacle.key });
      continue;
    }
    const place = obstacle.place!;
    lock(place.key);
    const captured = await captureStorageNode(context.filesRoot, obstacle.key);
    steps.push({
      action: "set_aside",
      sourceKey: obstacle.key,
      targetKey: place.key,
      expectedNodeType: captured.type,
      ...(captured.type === "file"
        ? {
            expectedSizeBytes: captured.sizeBytes,
            expectedChecksum: captured.checksum,
          }
        : { treeManifestDigest: captured.treeManifestDigest }),
    });
    if (!place.folder) continue;
    guards.set(place.folder.id, place.folder.storageRevision);
    const rows = keptRows(
      { id: mutation.ownerUserId, mutationId: mutation.id, sequence },
      place,
      captured,
    );
    operations.push(...rows.operations);
    entities.push(...rows.entities);
    kept.push({
      itemId: rows.rootId,
      kind: captured.type === "file" ? "file" : "folder",
      name: place.name,
    });
  }
  if (operations.length > STORAGE_MUTATION_CHUNK_SIZE) return null;
  const intentJson = {
    version: 1 as const,
    metadataOperations: operations,
    review: { keepFor: mutation.id },
  };
  return {
    input: {
      kind: KEEP_KIND,
      ownerUserId: mutation.ownerUserId,
      idempotencyKey: `${keepKeyPrefix(mutation.id)}${sequence}`,
      requestHash: hashStorageMutationRequest({ steps, operations }),
      intentJson: intentJson as unknown as JsonValue,
      resourceKeys,
      steps,
      entities,
      folderGuards: [...guards].map(([folderId, revision]) => ({
        folderId,
        revision,
      })),
      namesIgnoreCase: context.ignoresCase,
      sharedWithMutationId: mutation.id,
      sharedWithStoppedAt: mutation.recoveryRequiredAt,
    },
    kept,
    removedEmptyFolders: obstacles.filter((obstacle) => obstacle.drop).length,
  };
};

const reviewLeaseOwner = (who: string) =>
  `storage-review:${who}:${process.pid}`;

/** Runs a prepared or resumed change now, the way worker recovery would. */
export const executeReviewedStorageMutation = async ({
  mutationId,
  filesRoot,
  leaseOwner,
}: {
  mutationId: string;
  filesRoot: string;
  leaseOwner: string;
}) => {
  const current = await findStorageMutation(mutationId);
  if (!current) return null;
  if (
    current.status === "metadata_committed" ||
    current.status === "finalizing"
  ) {
    await recoverStorageMutationCleanup({ mutationId, filesRoot, leaseOwner });
  } else if (!PARENT_KINDS.has(current.kind)) {
    const claimed = await claimStorageMutation({ id: mutationId, leaseOwner });
    if (claimed) {
      await executeClaimedStorageMutation({
        mutation: claimed,
        filesRoot,
        leaseOwner,
        leaseToken: claimed.leaseToken,
        commitMetadata: (tx) =>
          applyStorageMutationIntentMetadata(tx, claimed.intentJson),
      });
    }
  }
  return (await findStorageMutation(mutationId))?.status ?? null;
};

const runKeepPlan = async (
  keep: KeepPlan,
  filesRoot: string,
  onPrepared: NonNullable<KeepPlan["input"]["onPrepared"]>,
) => {
  const prepared = await prepareStorageMutation({ ...keep.input, onPrepared });
  const status = await executeReviewedStorageMutation({
    mutationId: prepared.mutation.id,
    filesRoot,
    leaseOwner: reviewLeaseOwner("keep"),
  }).catch(() => null);
  return { id: prepared.mutation.id, succeeded: status === "succeeded" };
};

type RefreshResult = {
  stepPatch: Updateable<DB["StorageMutationStep"]>;
  operations: StorageMetadataOperation[];
  entities: StorageMutationEntityInput[];
};

// Every update in the plan commits before a refresh: the bulk rows first, then
// the ones in the intent, so a refresh counts both.
const bulkUpdateCounts = async (mutationId: string) =>
  new Map(
    (
      await sql<{ entityId: string; count: number }>`
        SELECT operation->>'entityId' AS "entityId", count(*)::integer AS count
        FROM "StorageMutationOperation"
        WHERE "mutationId" = ${mutationId} AND operation->>'action' = 'update'
        GROUP BY 1
      `.execute(getDb())
    ).rows.map((row) => [row.entityId, row.count]),
  );

const revisionAfterOperations = (
  mutation: Mutation,
  bulkUpdates: Map<string, number>,
  entityId: string,
) =>
  (bulkUpdates.get(entityId) ?? 0) +
  operationsOf(mutation).filter(
    (operation) =>
      operation.action === "update" && operation.entityId === entityId,
  ).length;

type LateEntity = StorageMutationEntityInput & {
  entityType: "file" | "folder";
};

/**
 * Files and folders that landed in the folder after its change was planned and
 * before it held its locks. The plan does not list them, but they have rows.
 */
const lateItemEntities = async (
  mutation: Mutation,
  rootId: string,
  sourceKey: string,
): Promise<LateEntity[]> => {
  const listed = new Set(mutation.entities.map((entity) => entity.entityId));
  const folders = await folderTree(rootId);
  const files = await getDb()
    .selectFrom("File")
    .select(["id", "storageRevision", "storageKey"])
    .where(
      "folderId",
      "in",
      folders.map((folder) => folder.id),
    )
    .where("deletedAt", "is", null)
    .where(sql<boolean>`starts_with("storageKey", ${`${sourceKey}/`})`)
    .execute();
  const entity = (
    entityType: "file" | "folder",
    row: { id: string; storageRevision: number },
    beforeJson: JsonValue,
  ): LateEntity[] =>
    listed.has(row.id)
      ? []
      : [
          {
            entityType,
            entityId: row.id,
            preRevision: row.storageRevision,
            postRevision: row.storageRevision + 1,
            beforeJson,
            afterJson: null,
          },
        ];
  return [
    ...folders.flatMap((folder) =>
      folder.deletedAt
        ? []
        : entity("folder", folder, {
            parentId: folder.parentId,
            name: folder.name,
          }),
    ),
    ...files.flatMap((file) =>
      entity("file", file, { storageKey: file.storageKey }),
    ),
  ];
};

/** What moving the folder to trash sets on everything inside it. */
const trashDataOf = (
  mutation: Mutation,
  rootId: string,
): Record<string, string> => {
  const update = operationsOf(mutation).find(
    (operation) =>
      operation.action === "update" && operation.entityId === rootId,
  );
  const { deletedAt, trashEntryId } = jsonOf(
    update?.action === "update" ? update.data : null,
  );
  return typeof deletedAt === "string" && typeof trashEntryId === "string"
    ? { deletedAt, trashEntryId }
    : {};
};

/**
 * Describes the item as it is on disk now: new size and checksum for a file;
 * for a folder, rows for files that appeared, new sizes for files that
 * changed, and "missing" for files that are gone. `finalKey` is where the
 * item ends up; `kept` is whether the change's own operations still run.
 */
// fallow-ignore-next-line complexity
const refreshItem = async (
  context: ReviewContext,
  step: Step,
  itemKey: string,
  finalKey: string,
  kept: boolean,
): Promise<RefreshResult | null> => {
  const { mutation } = context;
  const captured = await captureStorageNode(context.filesRoot, itemKey);
  const bulkUpdates = kept
    ? await bulkUpdateCounts(mutation.id)
    : new Map<string, number>();
  const revisionOf = (entity: Pick<ItemEntity, "entityId" | "preRevision">) =>
    entity.preRevision +
    (kept
      ? revisionAfterOperations(mutation, bulkUpdates, entity.entityId)
      : 0);
  if (captured.type === "file") {
    const stepPatch = {
      expectedNodeType: "file",
      expectedChecksum: captured.checksum,
      expectedSizeBytes: captured.sizeBytes,
      expectedFileStat: null,
      treeManifestDigest: null,
    };
    const created = createdFileOpOf(mutation, finalKey);
    if (created && kept) {
      created.data.sizeBytes = String(captured.sizeBytes);
      created.data.contentChecksum = captured.checksum;
      return { stepPatch, operations: [], entities: [] };
    }
    const entity = itemEntityOf(mutation, step);
    if (!entity) return null;
    return {
      stepPatch,
      operations: [
        {
          action: "update",
          entityType: "file",
          entityId: entity.entityId,
          preRevision: revisionOf(entity),
          data: {
            sizeBytes: String(captured.sizeBytes),
            contentChecksum: captured.checksum,
          },
        },
      ],
      entities: [],
    };
  }
  const root = itemEntityOf(mutation, step);
  if (!root || root.entityType !== "folder" || !step.sourceKey) return null;
  const late = await lateItemEntities(mutation, root.entityId, step.sourceKey);
  const members = [...mutation.entities, ...late];
  const folders = new Map(
    members
      .filter((entity) => entity.entityType === "folder")
      .map((entity) => [entity.entityId, entity]),
  );
  const relativeOf = (folderId: string): string | null => {
    if (folderId === root.entityId) return "";
    const entity = folders.get(folderId);
    const json = jsonOf(entity?.beforeJson);
    const parent =
      typeof json.parentId === "string" ? relativeOf(json.parentId) : null;
    return parent === null ? null : path.posix.join(parent, String(json.name));
  };
  const folderIdByRelative = new Map<string, string>();
  for (const id of folders.keys()) {
    const relative = relativeOf(id);
    if (relative !== null) folderIdByRelative.set(relative, id);
  }
  const files = members.filter((entity) => {
    const key = jsonOf(entity.beforeJson).storageKey;
    return (
      entity.entityType === "file" &&
      typeof key === "string" &&
      key.startsWith(`${step.sourceKey}/`)
    );
  });
  const rows = new Map(
    (
      await getDb()
        .selectFrom("File")
        .select(["id", "sizeBytes", "contentChecksum"])
        .where(
          "id",
          "in",
          files.map((entity) => entity.entityId),
        )
        .execute()
    ).map((row) => [row.id, row]),
  );
  const fileByRelative = new Map(
    files.map((entity) => [
      String(jsonOf(entity.beforeJson).storageKey).slice(
        step.sourceKey!.length + 1,
      ),
      entity,
    ]),
  );
  const creates: StorageMetadataOperation[] = [];
  const updates: StorageMetadataOperation[] = [];
  const entities: StorageMutationEntityInput[] = [...late];
  if (kept) {
    const trashed = trashDataOf(mutation, root.entityId);
    for (const { entityType, entityId, preRevision, beforeJson } of late) {
      const key = jsonOf(beforeJson).storageKey;
      const data = {
        ...trashed,
        ...(typeof key === "string"
          ? { storageKey: `${finalKey}${key.slice(step.sourceKey.length)}` }
          : {}),
      };
      updates.push({
        action: "update",
        entityType,
        entityId,
        preRevision,
        data,
      });
      bulkUpdates.set(entityId, 1);
    }
  }
  const seen = new Set<string>();
  const idFor = (relative: string) =>
    stableId(`${mutation.id}:refresh:${finalKey}:${relative}`);
  for (const entry of captured.entries) {
    const parent = path.posix.dirname(entry.relativeKey);
    const parentRelative = parent === "." ? "" : parent;
    const parentId =
      folderIdByRelative.get(parentRelative) ?? idFor(parentRelative);
    const name = path.posix.basename(entry.relativeKey);
    const storageKey = `${finalKey}/${entry.relativeKey}`;
    const isFolder = entry.kind === "directory";
    if (isFolder && folderIdByRelative.has(entry.relativeKey)) continue;
    const known = isFolder ? undefined : fileByRelative.get(entry.relativeKey);
    if (isFolder || !known) {
      const row = newItemRow(
        {
          id: idFor(entry.relativeKey),
          ownerUserId: mutation.ownerUserId,
          parentId,
          name,
          storageKey,
        },
        isFolder ? null : entry,
      );
      creates.push(row.operation);
      entities.push(row.entity);
      continue;
    }
    seen.add(known.entityId);
    const row = rows.get(known.entityId);
    if (
      row?.sizeBytes === entry.sizeBytes &&
      row.contentChecksum === entry.checksum
    ) {
      continue;
    }
    updates.push({
      action: "update",
      entityType: "file",
      entityId: known.entityId,
      preRevision: revisionOf(known),
      data: {
        sizeBytes: String(entry.sizeBytes),
        contentChecksum: entry.checksum,
      },
    });
  }
  const now = new Date().toISOString();
  for (const entity of files) {
    if (seen.has(entity.entityId)) continue;
    updates.push({
      action: "update",
      entityType: "file",
      entityId: entity.entityId,
      preRevision: revisionOf(entity),
      data: { storageStatus: "missing", storageMissingAt: now },
    });
  }
  const operations = [...creates, ...updates];
  if (operations.length > STORAGE_MUTATION_CHUNK_SIZE) {
    throw new StorageReviewTooBigError();
  }
  return {
    stepPatch: {
      expectedNodeType: "directory",
      treeManifestDigest: captured.treeManifestDigest,
      expectedChecksum: null,
      expectedSizeBytes: null,
      expectedFileStat: null,
    },
    operations,
    entities,
  };
};

const deleteOperation = (
  entityType: "file" | "folder",
  entityId: string,
  preRevision: number,
): StorageMetadataOperation => ({
  action: "delete",
  entityType,
  entityId,
  preRevision,
});

type TreeFolder = {
  id: string;
  parentId: string | null;
  name: string;
  deletedAt: Date | null;
  storageRevision: number;
  trashEntryId: string | null;
  depth: number;
};

const folderTree = (rootId: string) =>
  sql<TreeFolder>`
    WITH RECURSIVE tree AS (
      SELECT id, "parentId", name, "deletedAt", "storageRevision", "trashEntryId", 0 AS depth
        FROM "Folder" WHERE id = ${rootId}
      UNION ALL
      SELECT f.id, f."parentId", f.name, f."deletedAt", f."storageRevision", f."trashEntryId", tree.depth + 1
        FROM "Folder" f JOIN tree ON f."parentId" = tree.id
    )
    SELECT * FROM tree`
    .execute(getDb())
    .then((result) => result.rows);

const keepsVersions = async (fileIds: string[]) =>
  fileIds.length > 0 &&
  Number(
    (
      await getDb()
        .selectFrom("FileVersion")
        .select((eb) => eb.fn.countAll().as("count"))
        .where("fileId", "in", fileIds)
        .executeTakeFirstOrThrow()
    ).count,
  ) > 0;

/**
 * The rows of an item that is in neither place: the file, or the folder with
 * everything inside it. Refuses when something inside keeps its bytes
 * elsewhere, such as an item trashed on its own or a file's older versions,
 * so no stored file loses its row.
 */
const removeItemOperations = async (
  mutation: Mutation,
  step: Step,
): Promise<Pick<StepRewrite, "operations" | "entities"> | null> => {
  const root = itemEntityOf(mutation, step);
  if (!root) return null;
  const trashEntry = await getDb()
    .selectFrom("TrashEntry")
    .select("id")
    .where("rootEntityId", "=", root.entityId)
    .limit(1)
    .executeTakeFirst();
  const dropTrashEntry: StorageMetadataOperation[] = trashEntry
    ? [{ action: "delete_trash_entry", entityId: trashEntry.id }]
    : [];
  if (root.entityType === "file") {
    if (await keepsVersions([root.entityId])) return null;
    return {
      operations: [
        deleteOperation("file", root.entityId, root.preRevision),
        ...dropTrashEntry,
      ],
      entities: [],
    };
  }
  const folders = await folderTree(root.entityId);
  // A folder change that stopped halfway leaves some of them marked.
  const tree = folderTreeOf(mutation.intentJson);
  const ownStates = new Set([
    null,
    folders[0]?.trashEntryId ?? null,
    ...(tree ? [tree.from.trashEntryId, tree.to.trashEntryId] : []),
  ]);
  const files = await getDb()
    .selectFrom("File")
    .select(["id", "storageRevision", "storageKey"])
    .where(
      "folderId",
      "in",
      folders.map((folder) => folder.id),
    )
    .execute();
  const inItem = (key: string) =>
    [step.sourceKey, step.targetKey].some(
      (base) => base && key.startsWith(`${base}/`),
    );
  if (
    !files.every((file) => inItem(file.storageKey)) ||
    folders.some((folder) => !ownStates.has(folder.trashEntryId)) ||
    (await keepsVersions(files.map((file) => file.id)))
  ) {
    return null;
  }
  const rows = folders.length + files.length + dropTrashEntry.length;
  if (rows > STORAGE_MUTATION_CHUNK_SIZE) {
    throw new StorageReviewTooBigError();
  }
  // Rows inside the folder that the change did not list get locked too.
  const listed = new Set(
    mutation.entities.map(
      (entity) => `${entity.entityType}:${entity.entityId}`,
    ),
  );
  const lock = (
    entityType: "file" | "folder",
    row: { id: string; storageRevision: number },
  ): StorageMutationEntityInput[] =>
    listed.has(`${entityType}:${row.id}`)
      ? []
      : [
          {
            entityType,
            entityId: row.id,
            preRevision: row.storageRevision,
            postRevision: row.storageRevision + 1,
            beforeJson: null,
            afterJson: null,
          },
        ];
  return {
    operations: [
      ...files.map((file) =>
        deleteOperation("file", file.id, file.storageRevision),
      ),
      ...[...folders]
        .sort((left, right) => right.depth - left.depth)
        .map((folder) =>
          deleteOperation("folder", folder.id, folder.storageRevision),
        ),
      ...dropTrashEntry,
    ],
    entities: [
      ...files.flatMap((file) => lock("file", file)),
      ...folders.flatMap((folder) => lock("folder", folder)),
    ],
  };
};

type StepRewrite = {
  deleteStepIds: string[];
  pendingStepIds: string[];
  appliedStepIds: string[];
  patch?: {
    stepId: string;
    data: Updateable<DB["StorageMutationStep"]>;
  };
  newSteps: StorageMutationStepInput[];
  operations: StorageMetadataOperation[];
  entities: StorageMutationEntityInput[];
  undone: boolean;
  /** The owner says the folder in the new place is the one that moved. */
  acceptsTree?: boolean;
  /** False when the new operations replace the plan, bulk rows included. */
  keepsBulk: boolean;
};

const withoutQuotaChecks = (operations: StorageMetadataOperation[]) =>
  operations.filter((operation) => operation.action !== "assert_owner_quota");

// A folder kept before already holds create rows for what was in it then. A
// new refresh lists everything again under the same ids, so drop the old rows.
const withoutEarlierRefresh = (mutation: Mutation, finalKey: string) => {
  const created = new Set(
    mutation.entities
      .filter((entity) => {
        const key = jsonOf(entity.afterJson).storageKey;
        return (
          entity.preRevision === -1 &&
          typeof key === "string" &&
          key.startsWith(`${finalKey}/`)
        );
      })
      .map((entity) => entity.entityId),
  );
  return withoutQuotaChecks(operationsOf(mutation)).filter(
    (operation) =>
      !(
        (operation.action === "create_folder" ||
          operation.action === "create_file") &&
        created.has(operation.data.id)
      ),
  );
};

// fallow-ignore-next-line complexity
const planStepRewrite = async (
  context: ReviewContext,
  inspected: Inspected,
  rewrite: Rewrite,
): Promise<StepRewrite | null> => {
  const { mutation } = context;
  const step = inspected.step;
  const keep: StepRewrite = {
    deleteStepIds: [],
    pendingStepIds: inspected.resetStepIds,
    appliedStepIds: [],
    newSteps: [],
    operations: withoutQuotaChecks(operationsOf(mutation)),
    entities: [],
    undone: false,
    keepsBulk: true,
  };
  if (rewrite.type === "resume") return keep;
  if (rewrite.type === "accept") return { ...keep, acceptsTree: true };
  if (!step) {
    return rewrite.type === "undo"
      ? undoRewrite(context, inspected, null, null)
      : null;
  }
  if (rewrite.type === "skip") {
    return { ...keep, appliedStepIds: [step.id] };
  }
  if (rewrite.type === "refresh") {
    const refresh = await refreshItem(
      context,
      step,
      rewrite.itemKey,
      step.targetKey!,
      true,
    );
    if (!refresh) return null;
    const { treeManifestDigest } =
      refresh.stepPatch as Partial<StorageMutationStepInput>;
    return {
      ...keep,
      patch: { stepId: step.id, data: refresh.stepPatch },
      operations: [
        ...withoutEarlierRefresh(mutation, step.targetKey!).map((operation) =>
          // Restore and delete check the item in the trash against this digest.
          operation.action === "create_trash_entry" &&
          operation.data.storageRootKey === step.targetKey
            ? {
                ...operation,
                data: { ...operation.data, treeManifestDigest },
              }
            : operation,
        ),
        ...refresh.operations,
      ],
      entities: refresh.entities,
    };
  }
  if (rewrite.type === "undo") {
    const refresh =
      rewrite.refresh && rewrite.itemKey
        ? await refreshItem(
            context,
            step,
            rewrite.itemKey,
            step.sourceKey!,
            false,
          )
        : null;
    if (rewrite.refresh && !refresh) return null;
    return undoRewrite(context, inspected, rewrite.itemKey, refresh);
  }
  if (rewrite.type === "drop_item") {
    const operations = withoutQuotaChecks(operationsOf(mutation)).filter(
      (operation) =>
        !(
          operation.action === "create_file" &&
          operation.data.storageKey === step.targetKey
        ),
    );
    return { ...keep, deleteStepIds: [step.id], operations };
  }
  const removed = await removeItemOperations(mutation, step);
  if (!removed) return null;
  return {
    ...keep,
    deleteStepIds: mutation.steps
      .filter((candidate) => candidate.status !== "applied")
      .map((candidate) => candidate.id),
    ...removed,
    keepsBulk: false,
  };
};

const stepFingerprint = (step: Step) => ({
  expectedNodeType: step.expectedNodeType as "file" | "directory" | null,
  expectedSizeBytes: step.expectedSizeBytes,
  expectedChecksum: step.expectedChecksum,
  treeManifestDigest: step.treeManifestDigest,
});

/**
 * Undo as a forward plan: every rename that landed goes back, newest first,
 * and every folder it made is removed if it is still empty. The change's own
 * operations are dropped; only the item's new size, when it changed, commits.
 */
const undoRewrite = async (
  context: ReviewContext,
  inspected: Inspected,
  itemKey: string | null,
  refresh: RefreshResult | null,
): Promise<StepRewrite> => {
  const { mutation } = context;
  const reset = new Set(inspected.resetStepIds);
  const isItem = (step: Step) => step.id === inspected.step?.id;
  const landed = (step: Step) =>
    isItem(step)
      ? itemKey === step.targetKey
      : step.status === "applied" && !reset.has(step.id);
  // The stopped item goes back as it is now, the rest as they were captured.
  const fingerprint = (step: Step) =>
    isItem(step) && refresh
      ? (refresh.stepPatch as Partial<StorageMutationStepInput>)
      : stepFingerprint(step);
  const newSteps = [...forwardSteps(mutation)]
    .reverse()
    .filter(landed)
    .flatMap((step): StorageMutationStepInput[] => {
      if (step.action === "mkdir") {
        return [{ action: "remove_empty_tree", targetKey: step.targetKey }];
      }
      if (step.action !== "rename") return [];
      return [
        {
          action: "rename",
          sourceKey: step.targetKey,
          targetKey: step.sourceKey,
          ...fingerprint(step),
        },
      ];
    });
  return {
    deleteStepIds: mutation.steps
      .filter((step) => step.status !== "applied")
      .map((step) => step.id),
    pendingStepIds: [],
    appliedStepIds: [],
    newSteps,
    operations: refresh?.operations ?? [],
    entities: refresh?.entities ?? [],
    undone: true,
    keepsBulk: false,
  };
};

class StorageReviewChangedError extends Error {}

/** For an Undo: it still covers everything inside, but moves no row. */
const treeThatStays = ({
  trashEntry: _entry,
  deletes: _deletes,
  ...tree
}: FolderTreeChange): FolderTreeChange => ({
  ...tree,
  targetKey: tree.sourceKey,
  to: { ...tree.from, deletedAt: null },
});

const rewrittenIntent = (mutation: Mutation, rewrite: StepRewrite) => {
  const intent =
    mutation.intentJson as unknown as RecoverableStorageMutationIntent;
  // A parent keeps its own plan format; it only resumes.
  if (PARENT_KINDS.has(mutation.kind)) return intent;
  // An Undo or a Remove commits none of the bulk operations, so it drops their
  // count, or the old range the migration left. Completion clears the rows.
  const {
    bulkOperationCount: _bulk,
    bulkOperationsEnd: _end,
    tree,
    ...rest
  } = intent;
  // An Undo that stopped and is fixed again is still an Undo.
  const undone =
    rewrite.undone || storageReviewOutcomeOf(mutation.intentJson) === "undone";
  return {
    ...(undone || !rewrite.keepsBulk ? rest : intent),
    ...(tree && undone ? { tree: treeThatStays(tree) } : {}),
    ...(tree && rewrite.acceptsTree
      ? { tree: { ...tree, accepted: true } }
      : {}),
    metadataOperations: rewrite.operations,
    review: { outcome: undone ? "undone" : "fixed" },
  };
};

// Adds a fix to what the row holds now, not to an earlier read of it, so a
// fix another request recorded meanwhile stays. A fix with the same id (the
// keep's early write) is replaced.
const recordFix = async (
  tx: Db,
  mutationId: string,
  fix: StorageReviewFix,
  inspection?: StorageReviewInspection,
) => {
  const [row] = (
    await sql<{ reviewJson: JsonValue }>`
    SELECT "reviewJson" FROM "StorageMutation" WHERE id = ${mutationId}
    FOR UPDATE`.execute(tx)
  ).rows;
  const { fixes } = readStorageReviewRecord(row?.reviewJson ?? null);
  const record: StorageReviewRecord = {
    ...(inspection ? { inspection } : {}),
    fixes: [...fixes.filter((known) => known.id !== fix.id), fix],
  };
  await tx
    .updateTable("StorageMutation")
    .set({ reviewJson: toJson(record) })
    .where("id", "=", mutationId)
    .returning("id")
    .executeTakeFirstOrThrow();
};

const applyStepRewrite = async ({
  mutation,
  rewrite,
  fix,
  inspection,
}: {
  mutation: Mutation;
  rewrite: StepRewrite;
  fix: StorageReviewFix;
  inspection: StorageReviewInspection;
}) =>
  runStorageTransaction(async (tx) => {
    const now = new Date();
    const nextIntent = rewrittenIntent(mutation, rewrite);
    const updated = await tx
      .updateTable("StorageMutation")
      .set({
        status: mutation.metadataCommittedAt ? "finalizing" : "retrying",
        intentJson: toJson(nextIntent),
        reviewedAt: now,
        reviewNoticeSeenAt: null,
        nextAttemptAt: now,
        lastError: null,
      })
      .where("id", "=", mutation.id)
      .where("status", "=", "recovery_required")
      .where("recoveryRequiredAt", "=", mutation.recoveryRequiredAt)
      .executeTakeFirst();
    if (updated.numUpdatedRows !== 1n) throw new StorageReviewChangedError();
    // Read after the row lock: a keep written first borrows this change's
    // locks, so it must finish before this change runs again.
    if (await unfinishedKeepOf(mutation.id, tx)) {
      throw new StorageReviewChangedError();
    }
    await recordFix(tx, mutation.id, fix, inspection);
    if (rewrite.deleteStepIds.length) {
      await tx
        .deleteFrom("StorageMutationStep")
        .where("mutationId", "=", mutation.id)
        .where("id", "in", rewrite.deleteStepIds)
        .execute();
    }
    if (rewrite.pendingStepIds.length) {
      await tx
        .updateTable("StorageMutationStep")
        .set({ status: "pending", appliedAt: null })
        .where("mutationId", "=", mutation.id)
        .where("id", "in", rewrite.pendingStepIds)
        .execute();
    }
    if (rewrite.appliedStepIds.length) {
      await tx
        .updateTable("StorageMutationStep")
        .set({ status: "applied", appliedAt: now, lastError: null })
        .where("mutationId", "=", mutation.id)
        .where("id", "in", rewrite.appliedStepIds)
        .execute();
    }
    if (rewrite.patch) {
      await tx
        .updateTable("StorageMutationStep")
        .set({ ...rewrite.patch.data, lastError: null })
        .where("mutationId", "=", mutation.id)
        .where("id", "=", rewrite.patch.stepId)
        .execute();
    }
    let ordinal = Math.max(-1, ...mutation.steps.map((step) => step.ordinal));
    for (const steps of inChunks(rewrite.newSteps)) {
      await tx
        .insertInto("StorageMutationStep")
        .values(
          steps.map((step) => ({
            mutationId: mutation.id,
            ordinal: ++ordinal,
            action: step.action,
            sourceKey: step.sourceKey ?? null,
            targetKey: step.targetKey ?? null,
            expectedNodeType: step.expectedNodeType ?? null,
            expectedSizeBytes: step.expectedSizeBytes ?? null,
            expectedChecksum: step.expectedChecksum ?? null,
            treeManifestDigest: step.treeManifestDigest ?? null,
          })),
        )
        .execute();
    }
    // A refresh run again lists rows an earlier one already saved.
    for (const entities of inChunks(rewrite.entities)) {
      await tx
        .insertInto("StorageMutationEntity")
        .values(
          entities.map((entity) => ({
            mutationId: mutation.id,
            entityType: entity.entityType,
            entityId: entity.entityId,
            preRevision: entity.preRevision,
            postRevision: entity.postRevision,
            beforeJson: toJson(entity.beforeJson ?? null),
            afterJson: toJson(entity.afterJson ?? null),
          })),
        )
        .onConflict((conflict) => conflict.doNothing())
        .execute();
    }
    // A batch or trash parent stopped because this child did; it can go on.
    if (mutation.parentId) {
      await tx
        .updateTable("StorageMutation")
        .set({ status: "retrying", nextAttemptAt: now, lastError: null })
        .where("id", "=", mutation.parentId)
        .where("status", "=", "recovery_required")
        .execute();
    }
  });

export type StorageReviewResult =
  | { outcome: "resumed"; kept: StorageReviewKeptItem[] }
  | { outcome: "changed"; inspection: StorageReviewInspection | null }
  | { outcome: "busy"; mutationId?: string }
  | { outcome: "stopped"; mutationId: string };

const guardOf = (inspection: StorageReviewInspection) =>
  `${inspection.stepId ?? "none"}:${inspection.group}`;

/**
 * Applies one choice for a stopped change. The disk is checked again first;
 * a choice that no longer fits is refused with what was found instead.
 */
// fallow-ignore-next-line complexity
export const applyStorageReviewChoice = async ({
  mutationId,
  choice,
  seen,
  filesRoot,
  byUserId,
  automatic = false,
}: {
  mutationId: string;
  choice: StorageReviewChoice;
  /** The `seen` digest of the inspection the choice answers. */
  seen: string | null;
  filesRoot: string;
  byUserId: string | null;
  automatic?: boolean;
}): Promise<StorageReviewResult> => {
  const mutation = await findStorageMutation(mutationId);
  if (mutation?.status !== "recovery_required") {
    return { outcome: "changed", inspection: null };
  }
  const waiting = await unfinishedKeepOf(mutationId);
  if (waiting) return { outcome: "busy", mutationId: waiting.id };
  const context = await createContext(mutation, filesRoot);
  const inspected = withoutTooBig(mutation, await inspectStop(context));
  const record = readStorageReviewRecord(mutation.reviewJson);
  const plan = inspected.plans[choice];
  // A choice answers what the owner (or the worker) saw. If the disk now tells
  // a different story, show that instead of acting on it.
  const sawSomethingElse =
    choice !== "retry" && seen !== inspected.inspection.seen;
  if (
    !plan ||
    sawSomethingElse ||
    (automatic && inspected.inspection.auto !== choice)
  ) {
    await saveInspection(mutationId, inspected.inspection);
    return { outcome: "changed", inspection: inspected.inspection };
  }
  const rewrite = await planStepRewrite(context, inspected, plan.rewrite).catch(
    (error) => {
      if (error instanceof StorageReviewTooBigError) return "too_big" as const;
      throw error;
    },
  );
  if (rewrite === "too_big") {
    // Saved without this choice, so the page says why instead of offering it.
    const inspection = await saveInspection(
      mutationId,
      dropTooBig(inspected.inspection, [
        ...(inspected.inspection.tooBigChoices ?? []),
        choice,
      ]),
    );
    return { outcome: "changed", inspection };
  }
  if (!rewrite) {
    return { outcome: "changed", inspection: inspected.inspection };
  }
  const fix: StorageReviewFix = {
    id: randomUUID(),
    choice,
    automatic,
    byUserId,
    at: new Date().toISOString(),
    group: inspected.inspection.group,
    guard: guardOf(inspected.inspection),
    kept: [],
    removedEmptyFolders: 0,
  };
  const keepPlan = await buildKeepPlan(
    context,
    plan.obstacles,
    record.fixes.length,
  );
  if (plan.obstacles.length && !keepPlan) {
    return { outcome: "changed", inspection: inspected.inspection };
  }
  if (keepPlan) {
    const keptBy = (keepMutationId: string) =>
      keepPlan.kept.map((item) => ({ ...item, keepMutationId }));
    fix.removedEmptyFolders = keepPlan.removedEmptyFolders;
    // Recorded with the keep change itself, so the person still hears about
    // the copy if anything stops before this change resumes. Without an
    // inspection, the worker checks the change again once the keep is done.
    const keep = await runKeepPlan(keepPlan, filesRoot, (tx, keepId) =>
      recordFix(tx, mutationId, { ...fix, kept: keptBy(keepId) }),
    ).catch(() => null);
    if (!keep) return { outcome: "busy" };
    fix.kept = keptBy(keep.id);
    if (!keep.succeeded) return { outcome: "stopped", mutationId: keep.id };
  }
  try {
    await applyStepRewrite({
      mutation,
      rewrite,
      fix,
      inspection: inspected.inspection,
    });
  } catch (error) {
    if (error instanceof StorageReviewChangedError) {
      return { outcome: "changed", inspection: null };
    }
    throw error;
  }
  return { outcome: "resumed", kept: fix.kept };
};

const triedBefore = (record: StorageReviewRecord) =>
  record.fixes.some(
    (fix) =>
      fix.automatic &&
      record.inspection &&
      fix.guard === guardOf(record.inspection),
  );

type StoppedCandidate = {
  id: string;
  recoveryRequiredAt: Date | null;
  reviewJson: JsonValue;
};

// The stopped changes the worker has something to do for: no check since it
// stopped, or a check that found an automatic fix not tried for this step
// yet. The rest wait for the owner, or for a keep change, and stay out of the
// scan. The same rules as `storageReviewInspectionIsCurrent`, `triedBefore`
// and `unfinishedKeepOf`, in SQL. Least recently touched first: a change the
// worker could not move goes to the back, so it never blocks a newer one.
const workerCandidates = (take: number) =>
  sql<StoppedCandidate>`
    SELECT m.id, m."recoveryRequiredAt", m."reviewJson"
    FROM "StorageMutation" m
    CROSS JOIN LATERAL (SELECT m."reviewJson"->'inspection' AS i) seen
    WHERE m.status = 'recovery_required'
      AND NOT EXISTS (
        SELECT 1 FROM "StorageMutation" keep
        WHERE keep.kind = ${KEEP_KIND}
          AND keep."idempotencyKey" LIKE ${KEEP_KEY} || ':' || m.id || ':%'
          AND keep.status NOT IN ('succeeded', 'aborted')
      )
      AND (
        seen.i IS NULL
        OR m."recoveryRequiredAt" IS NULL
        OR (seen.i->>'checkedAt')::timestamptz < m."recoveryRequiredAt"
        OR (
          seen.i->>'auto' IS NOT NULL
          AND NOT EXISTS (
            SELECT 1
            FROM jsonb_array_elements(
              COALESCE(m."reviewJson"->'fixes', '[]'::jsonb)
            ) fix
            WHERE fix->>'automatic' = 'true'
              AND fix->>'guard' = COALESCE(seen.i->>'stepId', 'none')
                || ':' || (seen.i->>'group')
          )
        )
      )
    ORDER BY m."updatedAt" ASC
    LIMIT ${take}`
    .execute(getDb())
    .then((result) => result.rows);

const touch = (mutationId: string) =>
  getDb()
    .updateTable("StorageMutation")
    .set({ updatedAt: new Date() })
    .where("id", "=", mutationId)
    .where("status", "=", "recovery_required")
    .execute();

const fixAutomatically = async (
  candidate: StoppedCandidate,
  filesRoot: string,
) => {
  if (await unfinishedKeepOf(candidate.id)) return false;
  const record = readStorageReviewRecord(candidate.reviewJson);
  const inspection = storageReviewInspectionIsCurrent(candidate)
    ? record.inspection
    : await refreshStorageReviewInspection({
        mutationId: candidate.id,
        filesRoot,
      });
  if (!inspection?.auto || triedBefore({ ...record, inspection })) {
    return false;
  }
  const result = await applyStorageReviewChoice({
    mutationId: candidate.id,
    choice: inspection.auto,
    seen: inspection.seen,
    filesRoot,
    byUserId: null,
    automatic: true,
  });
  return result.outcome === "resumed";
};

/**
 * Worker pass: checks every newly stopped change, and fixes it by itself when
 * only one answer keeps every byte. A step it already fixed once and that
 * stopped again is left for the owner.
 */
export const reviewStoppedStorageMutations = async ({
  filesRoot,
  take = 20,
}: {
  filesRoot: string;
  take?: number;
}) => {
  let fixed = 0;
  for (const candidate of await workerCandidates(take)) {
    try {
      if (await fixAutomatically(candidate, filesRoot)) {
        fixed += 1;
        continue;
      }
    } catch (error) {
      console.warn("[worker] Storage review deferred.", {
        mutationId: candidate.id,
        error: error instanceof Error ? error.message : "Unknown error.",
      });
    }
    await touch(candidate.id);
  }
  return fixed;
};

export type RecoveredNoticeItem = {
  id: string;
  kind: "file" | "folder";
  name: string;
  /** The folder it sits in; null at the top of the drive. */
  folderId: string | null;
};

const noticeMutations = (ownerUserId: string) =>
  getDb()
    .selectFrom("StorageMutation")
    .select(["id", "reviewJson"])
    .where("ownerUserId", "=", ownerUserId)
    .where("reviewedAt", "is not", null)
    .where("reviewNoticeSeenAt", "is", null)
    .where("status", "in", ["succeeded", "aborted"])
    .orderBy("reviewedAt")
    .limit(50)
    .execute();

/**
 * Copies Staaash kept in this person's drive that they have not been told
 * about. `ids` names every change read, even one whose copies are gone, so
 * acknowledging them clears exactly what this answer covered.
 */
export const readRecoveredNotice = async (ownerUserId: string) => {
  const mutations = await noticeMutations(ownerUserId);
  if (mutations.length === 0) return null;
  const ids = mutations.map((mutation) => mutation.id);
  const kept = mutations.flatMap((mutation) =>
    readStorageReviewRecord(mutation.reviewJson).fixes.flatMap(
      (fix) => fix.kept,
    ),
  );
  if (kept.length === 0) return { ids, items: [] };
  const [files, folders] = await Promise.all([
    getDb()
      .selectFrom("File")
      .leftJoin("Folder", "Folder.id", "File.folderId")
      .select(["File.id", "File.originalName", "File.folderId"])
      .where(
        "File.id",
        "in",
        kept.filter((item) => item.kind === "file").map((item) => item.itemId),
      )
      .where("File.deletedAt", "is", null)
      // The notice shows outside Locked, so it leaves Locked's copies out.
      .where("Folder.locked", "is distinct from", true)
      .execute(),
    getDb()
      .selectFrom("Folder")
      .select(["id", "name", "parentId"])
      .where(
        "id",
        "in",
        kept
          .filter((item) => item.kind === "folder")
          .map((item) => item.itemId),
      )
      .where("deletedAt", "is", null)
      .where("locked", "=", false)
      .execute(),
  ]);
  const roots = new Set(
    (
      await getDb()
        .selectFrom("Folder")
        .select("id")
        .where("ownerUserId", "=", ownerUserId)
        .where("isFilesRoot", "=", true)
        .execute()
    ).map((folder) => folder.id),
  );
  const folderOf = (id: string | null) => (id && !roots.has(id) ? id : null);
  const items: RecoveredNoticeItem[] = [
    ...folders.map((folder) => ({
      id: folder.id,
      kind: "folder" as const,
      name: folder.name,
      folderId: folderOf(folder.parentId),
    })),
    ...files.map((file) => ({
      id: file.id,
      kind: "file" as const,
      name: file.originalName,
      folderId: folderOf(file.folderId),
    })),
  ];
  return { ids, items };
};

export const markRecoveredNoticeSeen = (ownerUserId: string, ids: string[]) =>
  getDb()
    .updateTable("StorageMutation")
    .set({ reviewNoticeSeenAt: new Date() })
    .where("id", "in", ids)
    .where("ownerUserId", "=", ownerUserId)
    .where("reviewNoticeSeenAt", "is", null)
    .execute();

/** Recent changes a review resumed, newest first, for the admin Storage page. */
export const listReviewedStorageMutations = async (take = 10) =>
  (
    await getDb()
      .selectFrom("StorageMutation")
      .select([
        "id",
        "kind",
        "status",
        "ownerUserId",
        "reviewedAt",
        "reviewJson",
      ])
      .where("reviewedAt", "is not", null)
      .where("kind", "!=", KEEP_KIND)
      .orderBy("reviewedAt", "desc")
      .limit(take)
      .execute()
  ).map((mutation) => {
    const last = readStorageReviewRecord(mutation.reviewJson).fixes.at(-1);
    return {
      id: mutation.id,
      kind: mutation.kind,
      status: mutation.status,
      ownerUserId: mutation.ownerUserId,
      reviewedAt: mutation.reviewedAt!,
      choice: last?.choice ?? null,
      automatic: last?.automatic ?? false,
      byUserId: last?.byUserId ?? null,
      keptCount: last?.kept.length ?? 0,
    };
  });

const LOCKED_ITEM = "Locked item";
const LOCKED_KEY = `/${LOCKED_FOLDER_NAME.replace(".", "\\.")}(/|$)`;

/** The changes that touch Locked. Owners see no names from inside it. */
const findLockedMutationIds = async (mutationIds: string[]) => {
  if (mutationIds.length === 0) return new Set<string>();
  const { rows } = await sql<{ id: string }>`
    SELECT e."mutationId" AS id FROM "StorageMutationEntity" e
    LEFT JOIN "Folder" fo ON e."entityType" = 'folder' AND fo.id = e."entityId"
    LEFT JOIN "File" fi ON e."entityType" = 'file' AND fi.id = e."entityId"
    LEFT JOIN "Folder" parent ON parent.id = fi."folderId"
    LEFT JOIN "TrashEntry" te ON te.id = COALESCE(fi."trashEntryId", fo."trashEntryId")
    WHERE e."mutationId" = ANY(${mutationIds}) AND (fo.locked OR parent.locked OR te.locked)
    UNION
    SELECT s."mutationId" FROM "StorageMutationStep" s
    WHERE s."mutationId" = ANY(${mutationIds})
      AND (s."sourceKey" ~ ${LOCKED_KEY} OR s."targetKey" ~ ${LOCKED_KEY})`.execute(
    getDb(),
  );
  return new Set(rows.map((row) => row.id));
};

const hideLockedNames = (record: StorageReviewRecord): StorageReviewRecord => ({
  ...(record.inspection
    ? {
        inspection: {
          ...record.inspection,
          itemName: record.inspection.itemName && LOCKED_ITEM,
          places: record.inspection.places.map((place) => ({
            ...place,
            label: `${place.label.split(" / ")[0]} / … / ${LOCKED_ITEM}`,
          })),
          choices: record.inspection.choices.map((choice) =>
            choice.copyName ? { ...choice, copyName: LOCKED_ITEM } : choice,
          ),
        },
      }
    : {}),
  fixes: record.fixes.map((fix) => ({
    ...fix,
    kept: fix.kept.map((item) => ({ ...item, name: LOCKED_ITEM })),
  })),
});

/** One change with its review, for the fix page. */
export const readStorageReview = async (mutationId: string) => {
  const mutation = await getDb()
    .selectFrom("StorageMutation")
    .select([
      "id",
      "kind",
      "status",
      "ownerUserId",
      "createdAt",
      "recoveryRequiredAt",
      "reviewedAt",
      "lastError",
      "reviewJson",
      "parentId",
    ])
    .where("id", "=", mutationId)
    .executeTakeFirst();
  if (!mutation) return null;
  const review = readStorageReviewRecord(mutation.reviewJson);
  const locked = (await findLockedMutationIds([mutation.id])).has(mutation.id);
  return {
    ...mutation,
    review: locked ? hideLockedNames(review) : review,
    inspectionIsCurrent: storageReviewInspectionIsCurrent(mutation),
  };
};

export const readStorageReviewSummaries = async (mutationIds: string[]) => {
  const rows = mutationIds.length
    ? await getDb()
        .selectFrom("StorageMutation")
        .select(["id", "reviewJson"])
        .where("id", "in", mutationIds)
        .execute()
    : [];
  const locked = await findLockedMutationIds(rows.map((row) => row.id));
  return new Map(
    rows.map((row) => {
      const record = readStorageReviewRecord(row.reviewJson);
      const inspection = (locked.has(row.id) ? hideLockedNames(record) : record)
        .inspection;
      return [
        row.id,
        inspection
          ? {
              group: inspection.group,
              itemName: inspection.itemName,
              error: inspection.error ?? null,
            }
          : null,
      ];
    }),
  );
};
