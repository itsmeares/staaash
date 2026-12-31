import { StorageMutationConflictError } from "./storage-mutation-conflict";
export { StorageMutationConflictError } from "./storage-mutation-conflict";
// Journal transitions intentionally repeat explicit CAS and fence predicates.
// fallow-ignore-file code-duplication
import { createHash, randomUUID } from "node:crypto";

import type { ExpressionBuilder, Selectable } from "kysely";

import { STORAGE_FULL_MESSAGE } from "@staaash/config";
import {
  hideLockedPaths,
  LOCKED_FOLDER_NAME,
} from "@staaash/config/file-names";

import { type Db, getDb, type JsonValue, sql, toJson } from "./client";
import {
  applyFolderTreeRows,
  deleteTreeFiles,
  deleteTreeFolders,
  findTreeFilesToDelete,
  type FolderTreeChange,
  folderTreeOf,
  type FolderTreeProgress,
  listTreeBlockers,
} from "./folder-tree-change";
import type { DB } from "./generated/database";
import {
  appendStorageChanges,
  forgetLockedItems,
  readStorageItemSnapshot,
} from "./storage-changes";
import {
  runStorageTransaction,
  waitForStorageAdmission,
  StorageAdmissionBusyError,
  storageSqlState,
  StorageTransactionUnavailableError,
  type StorageTransactionOptions,
} from "./storage-transactions";

const STORAGE_MUTATION_LEASE_MS = 30_000;
/** Wakes the worker when a change is handed to it, or has to be tried again. */
export const STORAGE_MUTATION_READY_CHANNEL = "staaash_storage_mutation_ready";
export const STORAGE_MUTATION_RENEW_MS = 10_000;
// Journal rows one storage transaction writes at most, so a folder with tens
// of thousands of items stays inside the five-second transaction limit.
export const STORAGE_MUTATION_CHUNK_SIZE = 1_000;
// Chunked preparation touches its row every chunk; one left this long
// belongs to a request that stopped before anything moved.
const PREPARING_STALE_MS = 60_000;

const STORAGE_MUTATION_KINDS = [
  "folder_create",
  "file_rename",
  "file_move",
  "file_trash",
  "file_restore",
  "folder_rename",
  "folder_move",
  "folder_trash",
  "folder_restore",
  "upload_create",
  "upload_replace",
  "file_keep_mine",
  "file_version_restore",
  "file_purge",
  "folder_purge",
  "version_purge",
  "clear_trash",
  "trash_retention",
  "batch_move",
  "derivative_publish",
  "derivative_purge",
  "archive_publish",
  "archive_purge",
  "legacy_recovery",
  "storage_review_keep",
  "account_delete",
] as const;

export const buildStorageMutationChildRequestHashPayload = ({
  operation,
  item,
  destinationFolderId,
}: {
  operation: "batch_move" | "clear_trash";
  item: { id: string; kind: "file" | "folder" };
  destinationFolderId?: string;
}) => {
  if (operation === "batch_move") {
    if (!destinationFolderId) {
      throw new Error("Batch-move child lacks destination folder.");
    }
    return item.kind === "file"
      ? {
          kind: "file_move" as const,
          fileId: item.id,
          destinationFolderId,
        }
      : {
          kind: "folder_move" as const,
          folderId: item.id,
          destinationFolderId,
        };
  }
  return item.kind === "file"
    ? { kind: "file_purge" as const, fileId: item.id }
    : { kind: "folder_purge" as const, folderId: item.id };
};

export const hashStorageMutationRequest = (value: unknown) =>
  createHash("sha256")
    .update(
      JSON.stringify(value, (_key, item) =>
        typeof item === "bigint" ? item.toString() : item,
      ),
    )
    .digest("hex");

export type StorageMutationKind = (typeof STORAGE_MUTATION_KINDS)[number];

/**
 * Single user operations. The executor may roll them back before metadata
 * commit. Purges, batch parents, and worker artifact publishes roll forward.
 */
export const USER_STORAGE_MUTATION_KINDS: ReadonlySet<string> = new Set([
  "folder_create",
  "file_rename",
  "file_move",
  "file_trash",
  "file_restore",
  "folder_rename",
  "folder_move",
  "folder_trash",
  "folder_restore",
  "upload_create",
  "upload_replace",
  "file_keep_mine",
  "file_version_restore",
] satisfies StorageMutationKind[]);
/**
 * Started by the worker, never by a request. An old job may run again under
 * its own key, so these keys are not remembered as used.
 */
const WORKER_STORAGE_MUTATION_KINDS = [
  "trash_retention",
  "derivative_publish",
  "derivative_purge",
  "archive_publish",
  "archive_purge",
  "account_delete",
] satisfies StorageMutationKind[];
export type StorageMutationStatus =
  | "preparing"
  | "prepared"
  | "running"
  | "metadata_committed"
  | "finalizing"
  | "succeeded"
  | "aborted"
  | "retrying"
  | "recovery_required";
type StorageMutationAction =
  | "mkdir"
  | "rename"
  | "delete_file"
  | "delete_tree"
  | "remove_empty_directory"
  | "set_aside"
  | "remove_empty_tree";

export type StorageMutationStepInput = {
  action: StorageMutationAction;
  sourceKey?: string | null;
  targetKey?: string | null;
  expectedNodeType?: "file" | "directory" | null;
  expectedSizeBytes?: bigint | null;
  expectedChecksum?: string | null;
  treeManifestDigest?: string | null;
  /** From `hashFileWithStat`: lets the first attempt trust the checksum. */
  expectedFileStat?: string | null;
};

export type StorageMutationEntityInput = {
  entityType:
    | "file"
    | "folder"
    | "derivative"
    | "archive"
    | "upload_session"
    | "version";
  entityId: string;
  preRevision: number;
  postRevision: number;
  beforeJson?: JsonValue | null;
  afterJson?: JsonValue | null;
};

type MetadataEntityType =
  | "file"
  | "folder"
  | "derivative"
  | "archive"
  | "version";

export type StorageMetadataOperation =
  | {
      action: "update";
      entityType: MetadataEntityType;
      entityId: string;
      preRevision: number;
      data: Record<string, string | number | boolean | null>;
    }
  | {
      action: "delete";
      entityType: MetadataEntityType;
      entityId: string;
      preRevision: number;
    }
  | {
      action: "create_file";
      data: {
        id: string;
        ownerUserId: string;
        folderId: string | null;
        originalName: string;
        storageKey: string;
        mimeType: string;
        sizeBytes: string;
        contentChecksum: string | null;
        /** ISO time; the modified time on the uploader's computer. */
        clientModifiedAt?: string | null;
      };
    }
  | {
      action: "create_file_version";
      data: {
        id: string;
        fileId: string;
        ownerUserId: string;
        storageKey: string;
        mimeType: string;
        sizeBytes: string;
        contentChecksum: string;
        clientModifiedAt: string | null;
        /** ISO time this content was saved, before it was replaced. */
        savedAt: string;
        editSessionId?: string | null;
        keptUntilDeleted?: boolean;
      };
    }
  | {
      action: "create_folder";
      data: {
        id: string;
        ownerUserId: string;
        parentId: string | null;
        name: string;
        /** Only for the Locked top folder. */
        isLockedRoot?: boolean;
      };
    }
  | {
      action: "complete_upload_session";
      entityId: string;
      ownerUserId: string;
      committedFileId: string;
      completedAt: string;
      storageMutationId: string;
    }
  | {
      action: "create_trash_entry";
      data: {
        id: string;
        ownerUserId: string;
        rootKind: "file" | "folder";
        rootEntityId: string;
        deletedAt: string;
        storageRootKey: string | null;
        treeManifestDigest?: string | null;
        layoutVersion: "isolated";
        /** Trashed from Locked; older intents leave it out. */
        locked?: boolean;
      };
    }
  | {
      action: "delete_trash_entry";
      entityId: string;
    }
  | {
      action: "assert_owner_quota";
      ownerUserId: string;
      additionalBytes: string;
    };

export type RecoverableStorageMutationIntent = {
  version: 1;
  metadataOperations: StorageMetadataOperation[];
  /**
   * How many operations wait in `StorageMutationOperation` rows. They change
   * only items inside a folder whose own change is in `metadataOperations`,
   * and commit a chunk per transaction before it, so the change feed covers
   * only the items the last transaction changes.
   */
  bulkOperationCount?: number;
  /** A folder change that covers everything inside with this one note. */
  tree?: FolderTreeChange;
  [key: string]: unknown;
};

type PrepareStorageMutationInput = {
  id?: string;
  reservedBytes?: bigint | null;
  parentId?: string | null;
  kind: StorageMutationKind;
  ownerUserId: string;
  idempotencyKey?: string | null;
  requestHash?: string | null;
  intentJson: JsonValue;
  initialResultJson?: JsonValue;
  resourceKeys?: string[];
  /**
   * Storage keys the mutation reads but does not change. They are locked like
   * step paths, so nothing moves or deletes them before the metadata commit.
   */
  readStorageKeys?: string[];
  steps: StorageMutationStepInput[];
  entities?: StorageMutationEntityInput[];
  /**
   * Folders the plan took its paths from. A rename, move or trash of one, or
   * of a folder above it, changes its revision, and the mutation is then
   * refused instead of writing to the folder's old path. Unlike an entity, a
   * guarded folder is not marked as changing, so it stays readable and many
   * mutations can guard it at once.
   */
  folderGuards?: Array<{ folderId: string; revision: number }>;
  /**
   * The storage disk treats names that differ only in case as one entry, so
   * a new or renamed name must not match an existing one in any case either.
   */
  namesIgnoreCase?: boolean;
  uploadSessionId?: string | null;
  /** Only while this commit attempt, from `beginSessionCommit`, still owns it. */
  uploadSessionAttempt?: Date;
  /** The device session that asked; children inherit their parent's. */
  originDeviceId?: string | null;
  /** The caller leaves the change to the worker, which may start it at once. */
  handOffToWorker?: boolean;
  /**
   * A stopped change whose locks and entity guards this one may share. A
   * review keeps copies at paths that change still holds, and that change
   * waits until it is done.
   */
  sharedWithMutationId?: string;
  /** When that change stopped: a change that resumed and stopped again since
   * is a different stop, and its locks are not lent. */
  sharedWithStoppedAt?: Date | null;
  /** Runs in the transaction that marks the change prepared. */
  onPrepared?: (tx: Db, mutationId: string) => Promise<unknown>;
};

type StorageMutationRow = Selectable<DB["StorageMutation"]>;
export type StorageMutationRecord = StorageMutationRow & {
  steps: Selectable<DB["StorageMutationStep"]>[];
  entities: Selectable<DB["StorageMutationEntity"]>[];
  resources: Selectable<DB["StorageMutationResource"]>[];
};

const withParts = async (
  db: Db,
  mutations: StorageMutationRow[],
): Promise<StorageMutationRecord[]> => {
  if (!mutations.length) return [];
  const ids = mutations.map((mutation) => mutation.id);
  const steps = await db
    .selectFrom("StorageMutationStep")
    .selectAll()
    .where("mutationId", "in", ids)
    .orderBy("ordinal")
    .execute();
  const entities = await db
    .selectFrom("StorageMutationEntity")
    .selectAll()
    .where("mutationId", "in", ids)
    .execute();
  const resources = await db
    .selectFrom("StorageMutationResource")
    .selectAll()
    .where("mutationId", "in", ids)
    .execute();
  const own = <T extends { mutationId: string }>(rows: T[], id: string) =>
    ids.length === 1 ? rows : rows.filter((row) => row.mutationId === id);
  return mutations.map((mutation) => ({
    ...mutation,
    steps: own(steps, mutation.id),
    entities: own(entities, mutation.id),
    resources: own(resources, mutation.id),
  }));
};

const findMutationBy = async (
  db: Db,
  column: "id" | "idempotencyKey",
  value: string,
) => {
  const mutation = await db
    .selectFrom("StorageMutation")
    .selectAll()
    .where(column, "=", value)
    .executeTakeFirst();
  return mutation ? (await withParts(db, [mutation]))[0]! : null;
};

const requireMutation = async (db: Db, id: string) => {
  const mutation = await findMutationBy(db, "id", id);
  if (!mutation) throw new Error(`Storage mutation ${id} is missing.`);
  return mutation;
};

export class StorageMutationFenceError extends Error {
  readonly code = "STORAGE_MUTATION_FENCE_LOST";

  constructor() {
    super("Storage mutation lease or fencing token is no longer valid.");
    this.name = "StorageMutationFenceError";
  }
}

export class StorageMutationIntentError extends Error {
  readonly code = "STORAGE_RECOVERY_REQUIRED";

  constructor(message: string) {
    super(message);
    this.name = "StorageMutationIntentError";
  }
}

export const DISK_FULL_MESSAGE =
  "The server is out of disk space. The owner needs to free some before anything new can be saved.";

const storageMutationRejections = {
  USER_STORAGE_QUOTA_EXCEEDED: {
    status: 413,
    message: STORAGE_FULL_MESSAGE,
  },
  STORAGE_PATH_TOO_LONG: {
    status: 400,
    message: "The name or path is too long for the storage filesystem.",
  },
  STORAGE_MUTATION_ABORTED: {
    status: 503,
    message: "Nothing was changed. Try again.",
  },
  STORAGE_ITEM_IN_USE: {
    status: 503,
    message:
      "A file here is open or being downloaded. Windows can't move it until that ends.",
  },
  UPLOAD_STORAGE_CAPACITY_EXCEEDED: {
    status: 507,
    message: DISK_FULL_MESSAGE,
  },
  STORAGE_ITEM_CHANGED: {
    status: 409,
    message: "This item changed while the request was starting. Try again.",
  },
  TRASH_HOLDS_UNKNOWN_FILES: {
    status: 409,
    message:
      "This folder stays in the trash. On the server it holds files Staaash doesn't know.",
  },
  ACCOUNT_DELETING: {
    status: 409,
    message: "This account is being deleted.",
  },
} as const;

export type StorageMutationRejectionCode =
  keyof typeof storageMutationRejections;

/**
 * A request that can never succeed as planned. Before metadata commit the
 * executor rolls such a mutation back and aborts it instead of retrying.
 */
export class StorageMutationRejectedError extends Error {
  readonly code: StorageMutationRejectionCode;
  readonly status: number;

  constructor(code: StorageMutationRejectionCode) {
    super(storageMutationRejections[code].message);
    this.name = "StorageMutationRejectedError";
    this.code = code;
    this.status = storageMutationRejections[code].status;
  }
}

export const storageMutationRejectionFromResult = (resultJson: unknown) => {
  const code = (resultJson as { abortedCode?: unknown } | null)?.abortedCode;
  return new StorageMutationRejectedError(
    typeof code === "string" && code in storageMutationRejections
      ? (code as StorageMutationRejectionCode)
      : "STORAGE_MUTATION_ABORTED",
  );
};

const metadataDateKeys = new Set([
  "deletedAt",
  "storageCheckedAt",
  "storageMissingAt",
  "storageDamagedAt",
  "generatedAt",
  "terminalAt",
  "stagingReleasedAt",
]);

const parseMetadataValue = (key: string, value: unknown) => {
  if (value === null) return null;
  if (typeof value !== "string") return value;
  if (metadataDateKeys.has(key)) return new Date(value);
  if (key === "sizeBytes" || key.endsWith("Bytes")) return BigInt(value);
  return value;
};

const parseMetadataData = (data: Record<string, unknown>) =>
  Object.fromEntries(
    Object.entries(data).map(([key, value]) => [
      key,
      parseMetadataValue(key, value),
    ]),
  );

const metadataTableByType = {
  file: "File",
  folder: "Folder",
  derivative: "MediaDerivative",
  archive: "ZipArchive",
  version: "FileVersion",
} as const;

const METADATA_ENTITY_TYPES = Object.keys(
  metadataTableByType,
) as MetadataEntityType[];

// The columns a stored change may write, with their types.
const metadataCastByKey: Record<string, string> = {
  name: "text",
  originalName: "text",
  fileId: "text",
  folderId: "text",
  parentId: "text",
  storageKey: "text",
  mimeType: "text",
  sizeBytes: "bigint",
  contentChecksum: "text",
  clientModifiedAt: "timestamptz(3)",
  updatedAt: "timestamptz(3)",
  deletedAt: "timestamptz(3)",
  trashEntryId: "text",
  status: "text",
  storageStatus: '"FileStorageStatus"',
  storageCheckedAt: "timestamptz(3)",
  storageMissingAt: "timestamptz(3)",
  storageDamagedAt: "timestamptz(3)",
  generatedAt: "timestamptz(3)",
  width: "integer",
  height: "integer",
  durationSeconds: "double precision",
  videoCodec: "text",
  audioCodec: "text",
  error: "text",
  fileName: "text",
  fileCount: "integer",
};

const applyBulkMetadataUpdates = async (
  tx: Db,
  operations: Array<Extract<StorageMetadataOperation, { action: "update" }>>,
) => {
  const entityType = operations[0]?.entityType;
  if (
    !entityType ||
    operations.some((item) => item.entityType !== entityType)
  ) {
    throw new StorageMutationIntentError("Invalid metadata update batch.");
  }
  const keys = Object.keys(operations[0].data).sort();
  if (
    operations.some(
      (item) => Object.keys(item.data).sort().join("\0") !== keys.join("\0"),
    )
  ) {
    throw new StorageMutationIntentError(
      "Metadata update batch has inconsistent columns.",
    );
  }
  for (const key of keys)
    if (!Object.hasOwn(metadataCastByKey, key))
      throw new StorageMutationIntentError(
        `Unsupported durable metadata column ${key}.`,
      );
  const values = operations.map((operation) => {
    const data = parseMetadataData(operation.data);
    return keys.length > 0
      ? sql`(${operation.entityId}::text, ${operation.preRevision}::integer, ${sql.join(
          keys.map(
            (key) => sql`${data[key]}::${sql.raw(metadataCastByKey[key]!)}`,
          ),
        )})`
      : sql`(${operation.entityId}::text, ${operation.preRevision}::integer)`;
  });
  const assignments = [
    sql.raw(`"storageRevision" = source."preRevision" + 1`),
    ...keys.map((key) => sql.raw(`"${key}" = source."${key}"`)),
  ];
  const sourceColumns = [
    sql.raw(`"id"`),
    sql.raw(`"preRevision"`),
    ...keys.map((key) => sql.raw(`"${key}"`)),
  ];
  const table = metadataTableByType[entityType];
  const { numAffectedRows } = await sql`
    UPDATE ${sql.raw(`"${table}"`)} AS target
      SET ${sql.join(assignments)}
      FROM (VALUES ${sql.join(values)}) AS source(${sql.join(sourceColumns)})
      WHERE target."id" = source."id"
        AND target."storageRevision" = source."preRevision"`.execute(tx);
  if (Number(numAffectedRows) !== operations.length) {
    throw new StorageMutationIntentError(
      `Metadata bulk CAS failed for ${entityType}.`,
    );
  }
};

type UpdateMetadataOperation = Extract<
  StorageMetadataOperation,
  { action: "update" }
>;
type DeleteMetadataOperation = Extract<
  StorageMetadataOperation,
  { action: "delete" }
>;
type NonUpdateMetadataOperation = Exclude<
  StorageMetadataOperation,
  UpdateMetadataOperation | DeleteMetadataOperation
>;

const parseRecoverableStorageMutationIntent = (
  intentJson: unknown,
): RecoverableStorageMutationIntent => {
  const candidate = intentJson as {
    version?: unknown;
    metadataOperations?: unknown;
  } | null;
  if (
    !candidate ||
    typeof candidate !== "object" ||
    candidate.version !== 1 ||
    !Array.isArray(candidate.metadataOperations)
  ) {
    throw new StorageMutationIntentError(
      "Mutation lacks a supported durable metadata intent.",
    );
  }
  return candidate as unknown as RecoverableStorageMutationIntent;
};

const metadataUpdateShape = (operation: UpdateMetadataOperation) =>
  `${operation.entityType}\0${Object.keys(operation.data).sort().join("\0")}`;

const takeMetadataUpdateBatch = (
  operations: StorageMetadataOperation[],
  operationIndex: number,
) => {
  const first = operations[operationIndex] as UpdateMetadataOperation;
  const shape = metadataUpdateShape(first);
  const batch = [first];
  while (
    operationIndex + batch.length < operations.length &&
    batch.length < STORAGE_MUTATION_CHUNK_SIZE
  ) {
    const candidate = operations[operationIndex + batch.length];
    if (
      candidate.action !== "update" ||
      metadataUpdateShape(candidate) !== shape
    ) {
      break;
    }
    batch.push(candidate);
  }
  return batch;
};

const takeMetadataDeleteBatch = (
  operations: StorageMetadataOperation[],
  operationIndex: number,
) => {
  const batch: DeleteMetadataOperation[] = [];
  for (const operation of operations.slice(operationIndex)) {
    if (operation.action !== "delete") break;
    if (batch[0] && operation.entityType !== batch[0].entityType) break;
    batch.push(operation);
  }
  return batch;
};

/**
 * Deleting a folder for good can take an older version first. Its row is gone
 * then and nothing else uses its path, so there is nothing left to refuse.
 */
const onlyLostVersions = async (
  tx: Db,
  operations: DeleteMetadataOperation[],
) =>
  operations[0].entityType === "version" &&
  !(await tx
    .selectFrom("FileVersion")
    .select("id")
    .where(
      "id",
      "in",
      operations.map((operation) => operation.entityId),
    )
    .limit(1)
    .executeTakeFirst());

const applyBulkMetadataDeletes = async (
  tx: Db,
  operations: DeleteMetadataOperation[],
) => {
  const table = metadataTableByType[operations[0].entityType];
  const count = Number(
    (
      await sql`
    DELETE FROM ${sql.raw(`"${table}"`)} AS target
    USING jsonb_to_recordset(${JSON.stringify(operations)}::jsonb)
      AS source("entityId" text, "preRevision" integer)
    WHERE target.id = source."entityId" AND target."storageRevision" = source."preRevision"
  `.execute(tx)
    ).numAffectedRows,
  );
  if (
    count !== operations.length &&
    !(await onlyLostVersions(tx, operations))
  ) {
    throw new StorageMutationIntentError(
      `Metadata delete CAS failed for ${operations[0].entityType}.`,
    );
  }
};

const assertOneMetadataRow = (count: number, message: string): undefined => {
  if (count !== 1) throw new StorageMutationIntentError(message);
};

const hasEnforcedStorageLimit = (
  limit: bigint | null | undefined,
): limit is bigint => typeof limit === "bigint" && limit > 0n;

const lockOwnerStorageLimit = async (tx: Db, ownerUserId: string) => {
  const users = (
    await sql<{
      storageLimitBytes: bigint | null;
      committedStorageBytes: bigint | null;
    }>`
    SELECT "storageLimitBytes", "committedStorageBytes"
      FROM "User"
     WHERE "id" = ${ownerUserId}
     FOR UPDATE NOWAIT
  `.execute(tx)
  ).rows;
  if (users[0]?.committedStorageBytes === null) {
    throw new StorageMutationIntentError(
      "Committed storage usage requires reconciliation.",
    );
  }
  const limit = users[0]?.storageLimitBytes;
  return hasEnforcedStorageLimit(limit) ? limit : null;
};

// Committed files, live upload-session reservations, and in-flight direct
// upload reservations all count against the quota.
const sumOwnerQuotaUsage = async (tx: Db, ownerUserId: string) => {
  const [usage] = (
    await sql<{ bytes: string }>`
    SELECT (
      (SELECT "committedStorageBytes" FROM "User" WHERE id = ${ownerUserId})
      + COALESCE((SELECT SUM("totalSizeBytes") FROM "UploadSession"
          WHERE "ownerUserId" = ${ownerUserId}
            AND (("status" IN ('allocating', 'created', 'receiving') AND "expiresAt" > ${new Date()})
              OR "status" = 'committing')), 0)
      + COALESCE((SELECT SUM("reservedBytes") FROM "StorageMutation"
          WHERE "ownerUserId" = ${ownerUserId} AND "reservedBytes" IS NOT NULL), 0)
    )::text AS bytes
  `.execute(tx)
  ).rows;
  return BigInt(usage.bytes);
};

const assertOwnerQuotaAvailable = async (
  tx: Db,
  ownerUserId: string,
  additionalBytes: bigint,
) => {
  const limit = await lockOwnerStorageLimit(tx, ownerUserId);
  if (limit === null) return;
  if ((await sumOwnerQuotaUsage(tx, ownerUserId)) + additionalBytes > limit) {
    throw new StorageMutationRejectedError("USER_STORAGE_QUOTA_EXCEEDED");
  }
};

const applyMetadataOperation = async (
  tx: Db,
  operation: Exclude<NonUpdateMetadataOperation, { action: "create_file" }>,
) => {
  switch (operation.action) {
    case "create_file_version":
      await tx
        .insertInto("FileVersion")
        .values({
          ...operation.data,
          sizeBytes: BigInt(operation.data.sizeBytes),
          clientModifiedAt: operation.data.clientModifiedAt
            ? new Date(operation.data.clientModifiedAt)
            : null,
          savedAt: new Date(operation.data.savedAt),
          storageRevision: 0,
        })
        .execute();
      return;
    case "create_folder":
      await tx
        .insertInto("Folder")
        .values({ ...operation.data, storageRevision: 0 })
        .execute();
      return;
    case "complete_upload_session": {
      const completedAt = new Date(operation.completedAt);
      const result = await tx
        .updateTable("UploadSession")
        .set({
          status: "completed",
          terminalAt: completedAt,
          stagingReleasedAt: completedAt,
          committedFileId: operation.committedFileId,
          cleanupLastError: null,
        })
        .where("id", "=", operation.entityId)
        .where("ownerUserId", "=", operation.ownerUserId)
        .where("status", "=", "committing")
        .where("stagingReleasedAt", "is", null)
        .where("storageMutationId", "=", operation.storageMutationId)
        .executeTakeFirst();
      assertOneMetadataRow(
        Number(result.numUpdatedRows),
        `Upload session ${operation.entityId} is not committing.`,
      );
      await tx
        .deleteFrom("UploadChunk")
        .where("sessionId", "=", operation.entityId)
        .execute();
      return;
    }
    case "create_trash_entry":
      await tx
        .insertInto("TrashEntry")
        .values({
          ...operation.data,
          deletedAt: new Date(operation.data.deletedAt),
        })
        .execute();
      return;
    case "delete_trash_entry": {
      const result = await tx
        .deleteFrom("TrashEntry")
        .where("id", "=", operation.entityId)
        .executeTakeFirst();
      assertOneMetadataRow(
        Number(result.numDeletedRows),
        `Trash entry ${operation.entityId} is missing.`,
      );
      return;
    }
    // Runs after this mutation's own reservation was released, so the check
    // sees the real committed total.
    case "assert_owner_quota":
      await assertOwnerQuotaAvailable(
        tx,
        operation.ownerUserId,
        BigInt(operation.additionalBytes),
      );
      return;
    // A stored change this version does not know must stop, not be skipped.
    default:
      throw new StorageMutationIntentError("Invalid metadata operation.");
  }
};

const bulkOperationCountOf = (intent: RecoverableStorageMutationIntent) => {
  // A range the operation rows migration could not move fails closed.
  if ("bulkOperationsEnd" in intent) {
    throw new StorageMutationIntentError("Invalid bulk operation range.");
  }
  const count = intent.bulkOperationCount ?? 0;
  if (!Number.isInteger(count) || count < 0) {
    throw new StorageMutationIntentError("Invalid bulk operation count.");
  }
  return count;
};

// Only an intent with bulk rows is read here; others commit whole.
const bulkIntentOf = (intentJson: unknown) =>
  intentJson &&
  typeof intentJson === "object" &&
  ("bulkOperationCount" in intentJson || "bulkOperationsEnd" in intentJson)
    ? parseRecoverableStorageMutationIntent(intentJson)
    : null;

/** The operations the metadata commit transaction itself applies. */
const committedOperationsOf = (intentJson: unknown) => {
  const intent = parseRecoverableStorageMutationIntent(intentJson);
  bulkOperationCountOf(intent);
  return intent.metadataOperations;
};

/**
 * The items the change feed compares, or null for every journal entity.
 * Items changed in bulk are inside a folder the commit itself changes, and
 * that folder's entry covers them.
 */
export const committedChangeFeedEntities = (intentJson: unknown) => {
  const intent = bulkIntentOf(intentJson);
  if (!intent || bulkOperationCountOf(intent) === 0) return null;
  return new Set(
    committedOperationsOf(intent).flatMap((operation) =>
      operation.action === "update" || operation.action === "delete"
        ? [`${operation.entityType}:${operation.entityId}`]
        : [],
    ),
  );
};

// A small folder changes whole in the last transaction, so it can still be
// rolled back until then. A larger one is done before that, in chunks, and so
// is everything inside a folder that is deleted for good.
const isLargeTree = (tree: FolderTreeChange) =>
  Boolean(tree.deletes) || tree.itemCount > STORAGE_MUTATION_CHUNK_SIZE;

export const applyStorageMutationIntentMetadata = async (
  tx: Db,
  intentJson: unknown,
) => {
  // First, because deleting the trash entry clears it from the folders inside.
  const tree = folderTreeOf(intentJson);
  if (tree && !isLargeTree(tree)) {
    const progress = { foldersAfter: "" };
    while (
      await applyFolderTreeRows(tx, tree, progress, STORAGE_MUTATION_CHUNK_SIZE)
    )
      continue;
  }
  await applyMetadataOperations(tx, committedOperationsOf(intentJson));
};

type FileCreateOperation = Extract<
  NonUpdateMetadataOperation,
  { action: "create_file" }
>;

const takeFileCreateBatch = (
  operations: StorageMetadataOperation[],
  operationIndex: number,
) => {
  const batch: FileCreateOperation[] = [];
  for (const operation of operations.slice(operationIndex)) {
    if (
      operation.action !== "create_file" ||
      batch.length === STORAGE_MUTATION_CHUNK_SIZE
    ) {
      break;
    }
    batch.push(operation);
  }
  return batch;
};

const applyMetadataOperations = async (
  tx: Db,
  operations: StorageMetadataOperation[],
) => {
  for (let operationIndex = 0; operationIndex < operations.length;) {
    const operation = operations[operationIndex];
    if (operation.action === "update") {
      const batch = takeMetadataUpdateBatch(operations, operationIndex);
      await applyBulkMetadataUpdates(tx, batch);
      operationIndex += batch.length;
      continue;
    }
    if (operation.action === "delete") {
      const batch = takeMetadataDeleteBatch(operations, operationIndex);
      await applyBulkMetadataDeletes(tx, batch);
      operationIndex += batch.length;
      continue;
    }
    if (operation.action === "create_file") {
      const batch = takeFileCreateBatch(operations, operationIndex);
      await tx
        .insertInto("File")
        .values(
          batch.map(({ data }) => ({
            ...data,
            sizeBytes: BigInt(data.sizeBytes),
            clientModifiedAt: data.clientModifiedAt
              ? new Date(data.clientModifiedAt)
              : null,
            storageStatus: "available",
            storageCheckedAt: new Date(),
            storageRevision: 0,
          })),
        )
        .execute();
      operationIndex += batch.length;
      continue;
    }
    await applyMetadataOperation(tx, operation);
    operationIndex += 1;
  }
};

const entityIdsOf = (
  entities: StorageMutationEntityInput[],
  entityType: StorageMutationEntityInput["entityType"],
) =>
  entities
    .filter((entity) => entity.entityType === entityType)
    .map((entity) => entity.entityId);

const refuseStoppedEntities = async (
  tx: Db,
  entities: StorageMutationEntityInput[],
  sharedWithMutationId?: string,
) => {
  // One `in` list per type: a pair per entity passes PostgreSQL's bind
  // parameter limit once a move guards tens of thousands of entities.
  const types = [...new Set(entities.map((entity) => entity.entityType))];
  let stopped = tx
    .selectFrom("StorageMutationEntity as entity")
    .innerJoin(
      "StorageMutation as mutation",
      "mutation.id",
      "entity.mutationId",
    )
    .select("entity.mutationId")
    .where("mutation.status", "=", "recovery_required")
    .where((eb) =>
      eb.or(
        types.map((type) =>
          eb.and([
            eb("entity.entityType", "=", type),
            eb("entity.entityId", "in", entityIdsOf(entities, type)),
          ]),
        ),
      ),
    );
  if (sharedWithMutationId)
    stopped = stopped.where("mutation.id", "!=", sharedWithMutationId);
  const blocked = await stopped.limit(1).executeTakeFirst();
  if (blocked) {
    throw new StorageMutationConflictError(
      "STORAGE_RECOVERY_REQUIRED",
      blocked.mutationId,
    );
  }
};

const validatePreparedEntityRevisions = async (
  tx: Db,
  entities: StorageMutationEntityInput[],
  sharedWithMutationId?: string,
) => {
  if (entities.length === 0) return;
  await refuseStoppedEntities(tx, entities, sharedWithMutationId);
  for (const entityType of METADATA_ENTITY_TYPES) {
    const ids = entityIdsOf(entities, entityType);
    if (!ids.length) continue;
    // The five tables name these two columns alike.
    const rows = await tx
      .selectFrom(metadataTableByType[entityType] as "File")
      .select(["id", "storageRevision"])
      .where("id", "in", ids)
      .execute();
    const revisionById = new Map(
      rows.map((row) => [row.id, row.storageRevision]),
    );
    for (const entity of entities) {
      if (entity.entityType !== entityType) continue;
      const revision = revisionById.get(entity.entityId);
      if (
        (entity.preRevision === -1 && revision !== undefined) ||
        (entity.preRevision !== -1 && revision !== entity.preRevision)
      ) {
        throw new StorageMutationConflictError("STORAGE_MUTATION_IN_PROGRESS");
      }
    }
  }
};

const validatePreparedFolderGuards = (
  tx: Db,
  guards: PrepareStorageMutationInput["folderGuards"] = [],
  sharedWithMutationId?: string,
) =>
  validatePreparedEntityRevisions(
    tx,
    guards.map(({ folderId, revision }) => ({
      entityType: "folder" as const,
      entityId: folderId,
      preRevision: revision,
      postRevision: revision,
      beforeJson: null,
      afterJson: null,
    })),
    sharedWithMutationId,
  );

type NamespaceTarget = {
  entityType: "file" | "folder";
  entityId: string;
  parentId: string | null;
  name: string;
};
const getPreparedMetadataOperations = (
  intentJson: JsonValue,
): StorageMetadataOperation[] | null => {
  if (
    !intentJson ||
    typeof intentJson !== "object" ||
    Array.isArray(intentJson) ||
    !("metadataOperations" in intentJson) ||
    !Array.isArray(intentJson.metadataOperations)
  ) {
    return null;
  }
  return intentJson.metadataOperations as unknown as StorageMetadataOperation[];
};

/**
 * A plan names its first `bulkOperationsEnd` operations as changes inside a
 * folder whose own change follows. Above a chunk they are stored as rows, a
 * chunk per transaction, and the intent keeps the rest and their count.
 */
const splitBulkOperations = (
  intentJson: JsonValue,
  operations: StorageMetadataOperation[],
) => {
  if (
    !intentJson ||
    typeof intentJson !== "object" ||
    Array.isArray(intentJson) ||
    !("bulkOperationsEnd" in intentJson)
  ) {
    return { intentJson, bulkOperations: [] };
  }
  const { bulkOperationsEnd: end, ...intent } = intentJson;
  if (end === undefined) return { intentJson: intent, bulkOperations: [] };
  if (
    typeof end !== "number" ||
    !Number.isInteger(end) ||
    end < 0 ||
    end > operations.length
  ) {
    throw new StorageMutationIntentError("Invalid bulk operation range.");
  }
  if (end === 0 || operations.length <= STORAGE_MUTATION_CHUNK_SIZE) {
    return { intentJson: intent, bulkOperations: [] };
  }
  return {
    intentJson: {
      ...intent,
      metadataOperations: operations.slice(end) as unknown as JsonValue,
      bulkOperationCount: end,
    },
    bulkOperations: operations.slice(0, end),
  };
};

// A retried chunk whose commit was lost writes the same ordinals again.
const insertStorageMutationOperations = (
  tx: Db,
  mutationId: string,
  firstOrdinal: number,
  operations: StorageMetadataOperation[],
) =>
  sql`
    INSERT INTO "StorageMutationOperation" ("mutationId", ordinal, operation)
    SELECT ${mutationId}, ${firstOrdinal}::integer + (position - 1)::integer, operation
    FROM jsonb_array_elements(${JSON.stringify(operations)}::jsonb)
      WITH ORDINALITY AS inputs(operation, position)
    ON CONFLICT ("mutationId", ordinal) DO NOTHING
  `.execute(tx);

const assertPreparedOwner = (actual: string, expected: string) => {
  if (actual !== expected) {
    throw new StorageMutationConflictError("STORAGE_MUTATION_IN_PROGRESS");
  }
};

const isNamespaceChangingUpdate = (operation: UpdateMetadataOperation) =>
  operation.data.deletedAt === null ||
  "name" in operation.data ||
  "originalName" in operation.data ||
  "folderId" in operation.data ||
  "parentId" in operation.data;

const readUpdatedNamespaces = async (
  tx: Db,
  ownerUserId: string,
  operations: StorageMetadataOperation[],
) => {
  const updates = operations.filter(
    (operation): operation is UpdateMetadataOperation =>
      operation.action === "update" && isNamespaceChangingUpdate(operation),
  );
  const idsFor = (entityType: "file" | "folder") =>
    updates
      .filter((operation) => operation.entityType === entityType)
      .map((operation) => operation.entityId);
  const fileIds = idsFor("file");
  const folderIds = idsFor("folder");
  const files = fileIds.length
    ? await tx
        .selectFrom("File")
        .select(["id", "folderId", "originalName", "deletedAt"])
        .where("ownerUserId", "=", ownerUserId)
        .where("id", "in", fileIds)
        .execute()
    : [];
  const folders = folderIds.length
    ? await tx
        .selectFrom("Folder")
        .select(["id", "parentId", "name", "deletedAt"])
        .where("ownerUserId", "=", ownerUserId)
        .where("id", "in", folderIds)
        .execute()
    : [];
  return new Map<string, PreparedNamespace>([
    ...files.map(
      (file) =>
        [
          `file:${file.id}`,
          {
            entityType: "file",
            parentId: file.folderId,
            name: file.originalName,
            deletedAt: file.deletedAt,
          },
        ] as const,
    ),
    ...folders.map(
      (folder) =>
        [
          `folder:${folder.id}`,
          {
            entityType: "folder",
            parentId: folder.parentId,
            name: folder.name,
            deletedAt: folder.deletedAt,
          },
        ] as const,
    ),
  ]);
};

type PreparedNamespace = {
  entityType: "file" | "folder";
  parentId: string | null;
  name: string;
  deletedAt: Date | null;
};

const updatedNamespaceTarget = (
  operation: UpdateMetadataOperation,
  current: PreparedNamespace,
): NamespaceTarget | null => {
  const deletedAt =
    "deletedAt" in operation.data
      ? operation.data.deletedAt
      : current.deletedAt;
  if (deletedAt !== null) return null;
  const parentKey = operation.entityType === "file" ? "folderId" : "parentId";
  const nameKey = operation.entityType === "file" ? "originalName" : "name";
  return {
    entityType: current.entityType,
    entityId: operation.entityId,
    parentId:
      parentKey in operation.data
        ? (operation.data[parentKey] as string | null)
        : current.parentId,
    name:
      nameKey in operation.data
        ? String(operation.data[nameKey])
        : current.name,
  };
};

const collectPreparedNamespaceOperation = (
  ownerUserId: string,
  operation: StorageMetadataOperation,
  currentNamespaces: Awaited<ReturnType<typeof readUpdatedNamespaces>>,
): NamespaceTarget | null => {
  if (operation.action === "create_file") {
    assertPreparedOwner(operation.data.ownerUserId, ownerUserId);
    return {
      entityType: "file",
      entityId: operation.data.id,
      parentId: operation.data.folderId,
      name: operation.data.originalName,
    };
  }
  if (operation.action === "create_folder") {
    assertPreparedOwner(operation.data.ownerUserId, ownerUserId);
    return {
      entityType: "folder",
      entityId: operation.data.id,
      parentId: operation.data.parentId,
      name: operation.data.name,
    };
  }
  if (operation.action !== "update" || !isNamespaceChangingUpdate(operation))
    return null;
  const current = currentNamespaces.get(
    `${operation.entityType}:${operation.entityId}`,
  );
  if (!current) return null;
  return updatedNamespaceTarget(operation, current);
};

const validatePreparedTrashRoots = async (
  tx: Db,
  trashStorageRoots: string[],
) => {
  if (!trashStorageRoots.length) return;
  const conflict = await tx
    .selectFrom("TrashEntry")
    .select("id")
    .where("storageRootKey", "in", trashStorageRoots)
    .limit(1)
    .executeTakeFirst();
  if (conflict) {
    throw new StorageMutationConflictError("STORAGE_MUTATION_IN_PROGRESS");
  }
};

const validatePreparedTargets = async (
  tx: Db,
  ownerUserId: string,
  targets: NamespaceTarget[],
  planned: Set<string>,
  namesIgnoreCase: boolean,
) => {
  for (const target of targets) {
    const name = namesIgnoreCase ? foldCase(target.name) : target.name;
    const key = `${target.parentId ?? ""}\0${name}`;
    if (planned.has(key)) {
      throw new StorageMutationConflictError("STORAGE_MUTATION_IN_PROGRESS");
    }
    planned.add(key);
  }
  if (!targets.length) return;
  const parentIds = [
    ...new Set(
      targets.map((target) => target.parentId).filter((id) => id !== null),
    ),
  ];
  const sameName = (column: string) =>
    namesIgnoreCase
      ? sql`lower(upper(${sql.raw(column)})) = lower(upper(target.name))`
      : sql`${sql.raw(column)} = target.name`;
  // Bind parent IDs before joining names, even when owner statistics are stale.
  const [conflict] = (
    await sql<{ exists: boolean }>`
    WITH targets AS (
      SELECT * FROM jsonb_to_recordset(${JSON.stringify(targets)}::jsonb)
        AS target("entityId" text, "parentId" text, name text)
    )
    SELECT EXISTS (
      SELECT 1 FROM targets target JOIN "File" file
        ON file."folderId" = target."parentId" AND ${sameName('file."originalName"')}
      WHERE file."ownerUserId" = ${ownerUserId} AND file."deletedAt" IS NULL
        AND file."folderId" = ANY(${parentIds}::text[])
        AND file.id <> target."entityId"
      UNION ALL
      SELECT 1 FROM targets target JOIN "Folder" folder
        ON folder."parentId" = target."parentId" AND ${sameName("folder.name")}
      WHERE folder."ownerUserId" = ${ownerUserId} AND folder."deletedAt" IS NULL
        AND folder."parentId" = ANY(${parentIds}::text[])
        AND folder.id <> target."entityId"
      UNION ALL
      SELECT 1 FROM targets target JOIN "File" file ON ${sameName('file."originalName"')}
      WHERE target."parentId" IS NULL AND file."folderId" IS NULL
        AND file."ownerUserId" = ${ownerUserId} AND file."deletedAt" IS NULL
        AND file.id <> target."entityId"
      UNION ALL
      SELECT 1 FROM targets target JOIN "Folder" folder ON ${sameName("folder.name")}
      WHERE target."parentId" IS NULL AND folder."parentId" IS NULL
        AND folder."ownerUserId" = ${ownerUserId} AND folder."deletedAt" IS NULL
        AND folder.id <> target."entityId"
    )
  `.execute(tx)
  ).rows;
  if (conflict.exists) {
    throw new StorageMutationConflictError("STORAGE_MUTATION_IN_PROGRESS");
  }
};

const validatePreparedNamespaces = async (
  tx: Db,
  ownerUserId: string,
  operations: StorageMetadataOperation[] | null,
  namesIgnoreCase: boolean,
  planned = new Set<string>(),
) => {
  if (!operations) return;
  const currentNamespaces = await readUpdatedNamespaces(
    tx,
    ownerUserId,
    operations,
  );
  const targets: NamespaceTarget[] = [];
  const trashStorageRoots: string[] = [];
  for (const operation of operations) {
    if (
      operation.action === "create_trash_entry" &&
      operation.data.storageRootKey
    ) {
      trashStorageRoots.push(operation.data.storageRootKey);
    }
    const target = collectPreparedNamespaceOperation(
      ownerUserId,
      operation,
      currentNamespaces,
    );
    if (target) targets.push(target);
  }
  await validatePreparedTrashRoots(tx, trashStorageRoots);
  await validatePreparedTargets(
    tx,
    ownerUserId,
    targets,
    planned,
    namesIgnoreCase,
  );
};

const isUniqueViolation = (error: unknown) =>
  storageSqlState(error) === "23505";

export const findStorageMutation = (id: string) =>
  findMutationBy(getDb(), "id", id);

export const findStorageMutationByIdempotencyKey = (idempotencyKey: string) =>
  findMutationBy(getDb(), "idempotencyKey", idempotencyKey);

type PrepareStorageMutationResult = {
  mutation: StorageMutationRecord;
  replayed: boolean;
};

const assertMatchingStorageMutationReplay = (
  existing: StorageMutationRecord,
  input: PrepareStorageMutationInput,
): PrepareStorageMutationResult => {
  if (
    existing.ownerUserId !== input.ownerUserId ||
    existing.kind !== input.kind ||
    existing.requestHash !== (input.requestHash ?? null)
  ) {
    throw new StorageMutationConflictError("STORAGE_IDEMPOTENCY_KEY_REUSED");
  }
  return { mutation: existing, replayed: true };
};

/**
 * Refuses a request whose record was already deleted. Call it after looking
 * for that record: the cleanup deletes it and adds its key in one step.
 */
export const assertStorageKeysUnused = async (keys: string[]) => {
  const used = (
    await sql<unknown>`
    SELECT 1 FROM "StorageUsedKey"
     WHERE key IN (SELECT md5(k)::uuid FROM unnest(${keys}::text[]) AS k)
     LIMIT 1`.execute(getDb())
  ).rows;
  if (used.length > 0) {
    throw new StorageMutationConflictError("STORAGE_IDEMPOTENCY_KEY_REUSED");
  }
};

const findPreparedMutationReplay = async (
  input: PrepareStorageMutationInput,
): Promise<PrepareStorageMutationResult | null> => {
  if (!input.idempotencyKey) return null;
  const existing = await findStorageMutationByIdempotencyKey(
    input.idempotencyKey,
  );
  if (!existing) {
    await assertStorageKeysUnused([input.idempotencyKey]);
    return null;
  }
  const replay = assertMatchingStorageMutationReplay(existing, input);
  if (existing.status !== "preparing") return replay;
  // A retry after the request that prepared it stopped starts over.
  const discarded = await discardPreparingStorageMutation(
    existing.id,
    new Date(Date.now() - PREPARING_STALE_MS),
  );
  return discarded ? null : replay;
};

const OWNER_RESOURCE_PREFIX = "owner:";

/**
 * Locks fold case on every disk: a disk that ignores case puts `Foo` and
 * `foo` in one place, and on one that does not, the two only wait for each
 * other. Upper first, so a dotless ı and an i both meet at I as on Windows.
 */
const foldCase = (value: string) => value.toUpperCase().toLowerCase();

/** The keys locks are held under: owner keys fold case. */
const lockKeys = (keys: string[]) =>
  Array.from(
    new Set(
      keys.map((key) =>
        key.startsWith(OWNER_RESOURCE_PREFIX) ? foldCase(key) : key,
      ),
    ),
  ).sort();

export const ownerResourceKey = (ownerUserId: string) =>
  `${OWNER_RESOURCE_PREFIX}${ownerUserId}`;

/**
 * Owner resources form a tree: `owner:<id>` locks the whole account and
 * `owner:<id>/<storage key>` locks one path and everything below it. Two owner
 * resources conflict when one equals or contains the other.
 */
export const storagePathResourceKey = (
  ownerUserId: string,
  storageKey: string,
) => `${ownerResourceKey(ownerUserId)}/${storageKey}`;

// A mutation locks the paths its steps touch and the paths it reads. One that
// names no path locks the whole account.
const deriveStorageMutationResourceKeys = (
  input: PrepareStorageMutationInput,
) => {
  const keys = [
    ...input.steps.flatMap((step) => [step.sourceKey, step.targetKey]),
    ...(input.readStorageKeys ?? []),
  ].flatMap((key) =>
    key ? [storagePathResourceKey(input.ownerUserId, key)] : [],
  );
  return keys.length > 0 ? keys : [ownerResourceKey(input.ownerUserId)];
};

const ownerOfResourceKey = (resourceKey: string) =>
  resourceKey.startsWith(OWNER_RESOURCE_PREFIX)
    ? resourceKey.slice(OWNER_RESOURCE_PREFIX.length).split("/")[0]!
    : null;

const resourceKeyAndAncestors = (resourceKey: string) => {
  const parts = resourceKey.split("/");
  return parts.map((_part, index) => parts.slice(0, index + 1).join("/"));
};

const assertNoOverlappingOwnerResources = async (
  tx: Db,
  resourceKeys: string[],
  selfMutationIds: string[] = [],
) => {
  const ownerKeys = resourceKeys.filter((key) => ownerOfResourceKey(key));
  const owners = Array.from(
    new Set(ownerKeys.map((key) => ownerOfResourceKey(key)!)),
  ).sort();
  // Serialize overlap checks per owner; the unique index only catches equal keys.
  for (const ownerUserId of owners) {
    const [lock] = (
      await sql<{ acquired: boolean }>`
      SELECT pg_try_advisory_xact_lock(
        hashtext(${`staaash:storage-owner-resources:${ownerUserId}`})
      ) AS acquired
    `.execute(tx)
    ).rows;
    if (!lock?.acquired) throw new StorageAdmissionBusyError();
  }
  if (!ownerKeys.length) return;
  // ponytail: scans active resources for descendants; add a prefix index if
  // in-flight mutations per instance ever reach the thousands.
  const conflicts = (
    await sql<{ mutationId: string }>`
    SELECT "mutationId"
      FROM "StorageMutationResource"
     WHERE "releasedAt" IS NULL
       AND NOT ("mutationId" = ANY(${selfMutationIds}::text[]))
       -- Also folded here: a lock taken before keys were folded may still be
       -- held. The plain match stays, so this only ever finds more.
       AND EXISTS (
         SELECT 1 FROM unnest(ARRAY["resourceKey", lower(upper("resourceKey"))]) AS held(key)
          WHERE held.key = ANY(${ownerKeys.flatMap(resourceKeyAndAncestors)}::text[])
             OR EXISTS (
               SELECT 1 FROM unnest(${ownerKeys}::text[]) AS requested(key)
                WHERE starts_with(held.key, requested.key || '/')
             )
       )
     LIMIT 1
  `.execute(tx)
  ).rows;
  if (conflicts[0]) {
    throw new StorageMutationConflictError(
      "STORAGE_MUTATION_IN_PROGRESS",
      conflicts[0].mutationId,
    );
  }
};

/** Shared by every new change; a recovery of the whole drive takes it alone. */
const takeAdmissionLock = async (tx: Db, exclusive = false) => {
  const { rows } = await sql<{ acquired: boolean }>`
    SELECT ${sql.raw(exclusive ? "pg_try_advisory_xact_lock" : "pg_try_advisory_xact_lock_shared")}(hashtext('staaash:storage-mutation-resource-acquisition')) AS acquired`.execute(
    tx,
  );
  if (!rows[0]?.acquired) throw new StorageAdmissionBusyError();
};

const acquireStorageMutationResources = async (
  tx: Db,
  resourceKeys: string[],
  selfMutationIds: string[] = [],
) => {
  if (resourceKeys.length === 0) return;
  const globalRequested = resourceKeys.includes("storage:global-recovery");
  await takeAdmissionLock(tx, globalRequested);
  let held = tx
    .selectFrom("StorageMutationResource")
    .select("mutationId")
    .where("releasedAt", "is", null)
    .where("mutationId", "not in", selfMutationIds);
  if (!globalRequested)
    held = held.where("resourceKey", "=", "storage:global-recovery");
  const conflictingResource = await held.limit(1).executeTakeFirst();
  if (conflictingResource) {
    throw new StorageMutationConflictError(
      "STORAGE_RECOVERY_REQUIRED",
      conflictingResource.mutationId,
    );
  }
  await assertNoOverlappingOwnerResources(tx, resourceKeys, selfMutationIds);
};

/** A child mutation counts as the same device's change as its parent. */
const parentOriginDeviceId = async (
  tx: Db,
  parentId: string | null | undefined,
) =>
  parentId
    ? ((
        await tx
          .selectFrom("StorageMutation")
          .select("originDeviceId")
          .where("id", "=", parentId)
          .executeTakeFirst()
      )?.originDeviceId ?? null)
    : null;

// JSON extraction preserves JSON null.
const insertStorageMutationEntities = async (
  tx: Db,
  mutationId: string,
  entities: StorageMutationEntityInput[],
) => {
  if (entities.length === 0) return;
  await sql`
    INSERT INTO "StorageMutationEntity" (
      id, "mutationId", "entityType", "entityId", "preRevision",
      "postRevision", "beforeJson", "afterJson"
    )
    SELECT gen_random_uuid()::text, ${mutationId}, entity->>'entityType',
      entity->>'entityId', (entity->>'preRevision')::integer,
      (entity->>'postRevision')::integer, entity->'beforeJson', entity->'afterJson'
    FROM jsonb_array_elements(${JSON.stringify(entities)}::jsonb) AS inputs(entity)
  `.execute(tx);
};

// Writes the mutation, its steps, and its locks; entities follow separately.
// fallow-ignore-next-line complexity
const createPreparingStorageMutation = async (
  tx: Db,
  input: PrepareStorageMutationInput,
  resourceKeys: string[],
) => {
  const originDeviceId =
    input.originDeviceId ?? (await parentOriginDeviceId(tx, input.parentId));
  // Await the parent separately so expired transactions cannot send child writes.
  const created = await tx
    .insertInto("StorageMutation")
    .values({
      id: input.id,
      parentId: input.parentId,
      kind: input.kind,
      status: "preparing",
      ownerUserId: input.ownerUserId,
      idempotencyKey: input.idempotencyKey,
      requestHash: input.requestHash,
      intentJson: toJson(input.intentJson),
      resultJson: toJson(input.initialResultJson),
      reservedBytes: input.reservedBytes ?? null,
      originDeviceId,
      nextAttemptAt: input.handOffToWorker ? new Date() : null,
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  if (input.steps.length || resourceKeys.length) {
    const steps = JSON.stringify(input.steps, (_key, value) =>
      typeof value === "bigint" ? String(value) : value,
    );
    await sql`
      WITH inserted_steps AS (
        INSERT INTO "StorageMutationStep" (
          id, "mutationId", ordinal, action, "sourceKey", "targetKey",
          "expectedNodeType", "expectedSizeBytes", "expectedChecksum",
          "treeManifestDigest", "expectedFileStat", "updatedAt"
        )
        SELECT gen_random_uuid()::text, ${created.id}, (ordinal - 1)::integer,
          step->>'action', step->>'sourceKey', step->>'targetKey',
          step->>'expectedNodeType', (step->>'expectedSizeBytes')::bigint,
          step->>'expectedChecksum', step->>'treeManifestDigest',
          step->>'expectedFileStat', CURRENT_TIMESTAMP
        FROM jsonb_array_elements(${steps}::jsonb) WITH ORDINALITY AS inputs(step, ordinal)
        RETURNING id
      )
      INSERT INTO "StorageMutationResource" (id, "resourceKey", "mutationId", "fenceToken")
      SELECT gen_random_uuid()::text, key, ${created.id}, 0
      FROM unnest(${resourceKeys}::text[]) AS inputs(key)
    `.execute(tx);
  }
  return created;
};

const finishStorageMutationPreparation = async (
  tx: Db,
  input: PrepareStorageMutationInput,
  mutationId: string,
) => {
  await linkPreparedUploadSession(tx, input, mutationId);
  await tx
    .updateTable("StorageMutation")
    .set({ status: "prepared" })
    .where("id", "=", mutationId)
    .execute();
  // Delivered on commit, so the worker wakes once the hand-off is visible.
  if (input.handOffToWorker) await notifyStorageMutationReady(tx);
  await input.onPrepared?.(tx, mutationId);
};

export const notifyStorageMutationReady = async (client: Db = getDb()) => {
  await sql`SELECT pg_notify(${STORAGE_MUTATION_READY_CHANNEL}, '')`.execute(
    client,
  );
};

const linkPreparedUploadSession = async (
  tx: Db,
  input: PrepareStorageMutationInput,
  mutationId: string,
) => {
  if (!input.uploadSessionId) return;
  let link = tx
    .updateTable("UploadSession")
    .set({ storageMutationId: mutationId })
    .where("id", "=", input.uploadSessionId)
    .where("ownerUserId", "=", input.ownerUserId)
    .where("status", "=", "committing")
    .where("storageMutationId", "is", null);
  if (input.uploadSessionAttempt)
    link = link.where("expiresAt", "=", input.uploadSessionAttempt);
  const linked = await link.executeTakeFirst();
  if (linked.numUpdatedRows !== 1n) {
    throw new StorageMutationIntentError(
      "Resumable upload cannot be linked to durable mutation.",
    );
  }
};

// Kinds an account being deleted may still start: the delete itself, and a
// review keep that lets the owner finish a change stopped before it.
const ACCOUNT_DELETING_KINDS: ReadonlySet<string> = new Set([
  "account_delete",
  "storage_review_keep",
]);

/**
 * Waits for every change being prepared to commit, and holds new ones back
 * until this transaction ends. Starting an account delete takes it, so each
 * change is either seen by the delete's wait or sees the delete.
 */
export const holdStorageAdmission = (tx: Db) =>
  sql`SELECT pg_advisory_xact_lock(hashtext('staaash:storage-mutation-resource-acquisition'))`.execute(
    tx,
  );

const assertOwnerNotDeleting = async (
  tx: Db,
  input: PrepareStorageMutationInput,
) => {
  if (ACCOUNT_DELETING_KINDS.has(input.kind)) return;
  await takeAdmissionLock(tx);
  // A child of a change accepted before the delete may finish it: the delete
  // waits for that parent, so refusing the child would stall both.
  const [owner] = (
    await sql<{ deletingAt: Date | null; parentId: string | null }>`
    SELECT u."deletingAt", parent.id AS "parentId"
    FROM "User" u
    LEFT JOIN "StorageMutation" parent
      ON parent.id = ${input.parentId ?? null}
      AND parent."ownerUserId" = u.id
      AND parent.status NOT IN ('succeeded', 'aborted')
    WHERE u.id = ${input.ownerUserId}`.execute(tx)
  ).rows;
  if (owner?.deletingAt && !owner.parentId) {
    throw new StorageMutationRejectedError("ACCOUNT_DELETING");
  }
};

// A review keep borrows a stopped change's locks. The row lock keeps that
// change stopped until the keep is written; after that, a resume waits for it.
const acquirePreparedResources = async (
  tx: Db,
  input: PrepareStorageMutationInput,
  resourceKeys: string[],
) => {
  await assertOwnerNotDeleting(tx, input);
  const shared = input.sharedWithMutationId;
  if (shared) {
    const stopped = (
      await sql<{ recoveryRequiredAt: Date | null }>`
      SELECT "recoveryRequiredAt" FROM "StorageMutation"
      WHERE id = ${shared} AND status = 'recovery_required'
      FOR UPDATE`.execute(tx)
    ).rows;
    const stoppedAt = stopped[0]?.recoveryRequiredAt?.getTime() ?? null;
    if (
      stopped.length !== 1 ||
      stoppedAt !== (input.sharedWithStoppedAt?.getTime() ?? null)
    ) {
      throw new StorageMutationConflictError(
        "STORAGE_MUTATION_IN_PROGRESS",
        shared,
      );
    }
  }
  await acquireStorageMutationResources(
    tx,
    resourceKeys,
    shared ? [shared] : [],
  );
};

const prepareStorageMutationTransaction = async (
  tx: Db,
  input: PrepareStorageMutationInput,
  resourceKeys: string[],
  operations: StorageMetadataOperation[] | null,
) => {
  if (input.reservedBytes) {
    await assertOwnerQuotaAvailable(tx, input.ownerUserId, input.reservedBytes);
  }
  await acquirePreparedResources(tx, input, resourceKeys);
  // After the path locks: nothing can rename a guarded folder from here on.
  await validatePreparedFolderGuards(
    tx,
    input.folderGuards,
    input.sharedWithMutationId,
  );
  const created = await createPreparingStorageMutation(tx, input, resourceKeys);
  const entities = input.entities ?? [];
  await insertStorageMutationEntities(tx, created.id, entities);
  await validatePreparedEntityRevisions(
    tx,
    entities,
    input.sharedWithMutationId,
  );
  await validatePreparedNamespaces(
    tx,
    input.ownerUserId,
    operations,
    input.namesIgnoreCase ?? false,
  );
  await finishStorageMutationPreparation(tx, input, created.id);
  return requireMutation(tx, created.id);
};

const discardPreparingStorageMutation = async (
  id: string,
  updatedBefore?: Date,
) => {
  let discard = getDb()
    .deleteFrom("StorageMutation")
    .where("id", "=", id)
    .where("status", "=", "preparing");
  if (updatedBefore) discard = discard.where("updatedAt", "<", updatedBefore);
  return (await discard.executeTakeFirst()).numDeletedRows === 1n;
};

/**
 * Removes chunked preparations whose request stopped. Nothing on disk moved
 * yet, so deleting the journal rows and their locks leaves every byte as it
 * was.
 */
export const discardStalePreparingStorageMutations = async (now = new Date()) =>
  Number(
    (
      await getDb()
        .deleteFrom("StorageMutation")
        .where("status", "=", "preparing")
        .where("updatedAt", "<", new Date(now.getTime() - PREPARING_STALE_MS))
        .executeTakeFirst()
    ).numDeletedRows,
  );

// Each chunk first touches the row; a discarded preparation stops here.
const runPreparationChunk = <T>(
  mutationId: string,
  work: (tx: Db) => Promise<T>,
) =>
  runStorageTransaction(async (tx) => {
    const touched = await tx
      .updateTable("StorageMutation")
      .set({ updatedAt: new Date() })
      .where("id", "=", mutationId)
      .where("status", "=", "preparing")
      .executeTakeFirst();
    if (touched.numUpdatedRows !== 1n) throw new StorageAdmissionBusyError();
    return work(tx);
  });

const needsChunkedPreparation = (
  input: PrepareStorageMutationInput,
  operations: StorageMetadataOperation[] | null,
) =>
  (input.entities?.length ?? 0) > STORAGE_MUTATION_CHUNK_SIZE ||
  (operations?.length ?? 0) > STORAGE_MUTATION_CHUNK_SIZE;

/**
 * The first transaction takes the locks and writes the mutation as
 * `preparing`, which no executor runs. Entities, bulk operations and checks
 * follow a chunk per transaction, and the last one marks it `prepared`.
 */
const prepareChunkedStorageMutation = async (
  input: PrepareStorageMutationInput,
  resourceKeys: string[],
  options: StorageTransactionOptions,
  operations: StorageMetadataOperation[],
  bulkOperations: StorageMetadataOperation[],
) => {
  const created = await runStorageTransaction(async (tx) => {
    if (input.reservedBytes) {
      await assertOwnerQuotaAvailable(
        tx,
        input.ownerUserId,
        input.reservedBytes,
      );
    }
    await acquirePreparedResources(tx, input, resourceKeys);
    await validatePreparedFolderGuards(
      tx,
      input.folderGuards,
      input.sharedWithMutationId,
    );
    return createPreparingStorageMutation(tx, input, resourceKeys);
  }, options);
  try {
    const entities = input.entities ?? [];
    for (let at = 0; at < entities.length; at += STORAGE_MUTATION_CHUNK_SIZE) {
      const chunk = entities.slice(at, at + STORAGE_MUTATION_CHUNK_SIZE);
      await runPreparationChunk(created.id, async (tx) => {
        await insertStorageMutationEntities(tx, created.id, chunk);
        await validatePreparedEntityRevisions(
          tx,
          chunk,
          input.sharedWithMutationId,
        );
      });
    }
    for (
      let at = 0;
      at < bulkOperations.length;
      at += STORAGE_MUTATION_CHUNK_SIZE
    ) {
      const chunk = bulkOperations.slice(at, at + STORAGE_MUTATION_CHUNK_SIZE);
      await runPreparationChunk(created.id, (tx) =>
        insertStorageMutationOperations(tx, created.id, at, chunk),
      );
    }
    const planned = new Set<string>();
    for (
      let at = 0;
      at < operations.length;
      at += STORAGE_MUTATION_CHUNK_SIZE
    ) {
      const chunk = operations.slice(at, at + STORAGE_MUTATION_CHUNK_SIZE);
      await runPreparationChunk(created.id, (tx) =>
        validatePreparedNamespaces(
          tx,
          input.ownerUserId,
          chunk,
          input.namesIgnoreCase ?? false,
          planned,
        ),
      );
    }
    await runPreparationChunk(created.id, (tx) =>
      finishStorageMutationPreparation(tx, input, created.id),
    );
  } catch (error) {
    await discardPreparingStorageMutation(created.id).catch(() => undefined);
    throw error;
  }
  // Read after the commit: every entity of a large mutation does not fit in
  // one transaction's time on a slow server.
  return requireMutation(getDb(), created.id);
};

const resolvePreparationConflict = async (
  error: unknown,
  input: PrepareStorageMutationInput,
  resourceKeys: string[],
): Promise<PrepareStorageMutationResult> => {
  if (!isUniqueViolation(error)) throw error;
  const replay = await findPreparedMutationReplay(input);
  if (replay) return replay;
  const owningResource = await getDb()
    .selectFrom("StorageMutationResource")
    .select("mutationId")
    .where("resourceKey", "in", resourceKeys)
    .where("releasedAt", "is", null)
    .limit(1)
    .executeTakeFirst();
  throw new StorageMutationConflictError(
    "STORAGE_MUTATION_IN_PROGRESS",
    owningResource?.mutationId,
  );
};

// A review fix runs beside the stopped change it repairs. Paths that change
// still holds stay locked by it, so the fix does not lock them twice.
const withoutSharedKeys = async (
  resourceKeys: string[],
  sharedWithMutationId: string | undefined,
) => {
  if (!sharedWithMutationId) return resourceKeys;
  const held = await getDb()
    .selectFrom("StorageMutationResource")
    .select("resourceKey")
    .where("mutationId", "=", sharedWithMutationId)
    .where("releasedAt", "is", null)
    .where("resourceKey", "in", resourceKeys)
    .execute();
  const heldKeys = new Set(held.map((resource) => resource.resourceKey));
  return resourceKeys.filter((key) => !heldKeys.has(key));
};

export const prepareStorageMutation = async (
  input: PrepareStorageMutationInput,
  options: StorageTransactionOptions = {},
): Promise<PrepareStorageMutationResult> => {
  const resourceKeys = await withoutSharedKeys(
    lockKeys(input.resourceKeys ?? deriveStorageMutationResourceKeys(input)),
    input.sharedWithMutationId,
  );
  const replay = await findPreparedMutationReplay(input);
  if (replay) return replay;
  const operations = getPreparedMetadataOperations(input.intentJson);
  const { intentJson, bulkOperations } = splitBulkOperations(
    input.intentJson,
    operations ?? [],
  );
  const stored = { ...input, intentJson };
  try {
    const mutation = needsChunkedPreparation(input, operations)
      ? await prepareChunkedStorageMutation(
          stored,
          resourceKeys,
          options,
          operations ?? [],
          bulkOperations,
        )
      : await runStorageTransaction(
          (tx) =>
            prepareStorageMutationTransaction(
              tx,
              stored,
              resourceKeys,
              operations,
            ),
          options,
        );
    return { mutation, replayed: false };
  } catch (error) {
    return resolvePreparationConflict(error, input, resourceKeys);
  }
};

// A user action whose claim keeps failing on database errors gives up instead
// of blocking its items forever. Waiting behind another live mutation is not
// a failure and never counts.
const STORAGE_MUTATION_MAX_CLAIM_FAILURES = 10;
const STORAGE_MUTATION_CLAIM_GIVE_UP_MS = 5 * 60_000;

const releaseAbortedStorageMutation = async (
  tx: Db,
  mutationId: string,
  abortedAt: Date,
) => {
  await tx
    .updateTable("StorageMutationResource")
    .set({ releasedAt: abortedAt })
    .where("mutationId", "=", mutationId)
    .where("releasedAt", "is", null)
    .execute();
  // A resumable commit cannot be retried once aborted; release its quota.
  await tx
    .updateTable("UploadSession")
    .set({ status: "failed", terminalAt: abortedAt, storageMutationId: null })
    .where("storageMutationId", "=", mutationId)
    .execute();
};

const abortedStorageMutationData = (
  rejection: StorageMutationRejectedError,
  error: string,
  abortedAt: Date,
) => ({
  status: "aborted",
  idempotencyKey: null,
  reservedBytes: null,
  resultJson: toJson({ abortedCode: rejection.code }),
  completedAt: abortedAt,
  leaseOwner: null,
  leaseExpiresAt: null,
  nextAttemptAt: null,
  lastError: error.slice(0, 4_000),
});

/**
 * Aborts a mutation that never started: never claimed, no applied step, and
 * no child. Nothing on disk changed, so its locks and items are released.
 * Returns false when the mutation has started or is busy.
 */
export const abortUnstartedStorageMutation = async ({
  mutationId,
  error,
  now = new Date(),
}: {
  mutationId: string;
  error: string;
  now?: Date;
}) => {
  try {
    return await runStorageTransaction(async (tx) => {
      const unstarted = (
        await sql<{ id: string }>`
        SELECT mutation.id FROM "StorageMutation" mutation
         WHERE mutation.id = ${mutationId}
           AND mutation.status = 'prepared'
           AND mutation."leaseToken" = 0
           AND NOT EXISTS (
             SELECT 1 FROM "StorageMutationStep" step
              WHERE step."mutationId" = mutation.id AND step.status <> 'pending'
           )
           AND NOT EXISTS (
             SELECT 1 FROM "StorageMutation" child
              WHERE child."parentId" = mutation.id
           )
         FOR UPDATE NOWAIT
      `.execute(tx)
      ).rows;
      if (!unstarted[0]) return false;
      await tx
        .updateTable("StorageMutation")
        .set(
          abortedStorageMutationData(
            new StorageMutationRejectedError("STORAGE_MUTATION_ABORTED"),
            error,
            now,
          ),
        )
        .where("id", "=", mutationId)
        .returning("id")
        .executeTakeFirstOrThrow();
      await releaseAbortedStorageMutation(tx, mutationId, now);
      return true;
    });
  } catch (cause) {
    if (cause instanceof StorageAdmissionBusyError) return false;
    throw cause;
  }
};

const mayGiveUpUnstarted = (
  mutation: {
    claimFailureCount: number;
    createdAt: Date;
    kind: string;
    parentId: string | null;
  },
  now: Date,
) =>
  mutation.parentId === null &&
  (USER_STORAGE_MUTATION_KINDS.has(mutation.kind) ||
    mutation.kind === "batch_move") &&
  mutation.claimFailureCount >= STORAGE_MUTATION_MAX_CLAIM_FAILURES &&
  now.getTime() - mutation.createdAt.getTime() >=
    STORAGE_MUTATION_CLAIM_GIVE_UP_MS;

// Written outside the failed claim, whose own writes rolled back.
const recordStorageMutationClaimFailure = async (
  id: string,
  error: Error,
  now: Date,
) => {
  // The wrapper's message is fixed; the cause says what the database did.
  const detail =
    error.cause instanceof Error ? error.cause.message : error.message;
  const [mutation] = (
    await sql<{
      claimFailureCount: number;
      createdAt: Date;
      kind: string;
      parentId: string | null;
    }>`
    UPDATE "StorageMutation"
       SET "claimFailureCount" = "claimFailureCount" + 1,
           "lastError" = ${detail.slice(0, 4_000)},
           "updatedAt" = ${now}
     WHERE "id" = ${id} AND "status" = 'prepared' AND "leaseToken" = 0
    RETURNING "claimFailureCount", "createdAt", "kind", "parentId"
  `.execute(getDb())
  ).rows;
  if (mutation && mayGiveUpUnstarted(mutation, now)) {
    await abortUnstartedStorageMutation({
      mutationId: id,
      error: detail,
      now,
    });
  }
};

export type ClaimedStorageMutation = StorageMutationRecord & {
  leaseOwner: string;
  leaseToken: bigint;
  leaseExpiresAt: Date;
};

const readClaimed = async (id: string, leaseOwner: string) => {
  const mutation = await findStorageMutation(id);
  if (
    !mutation ||
    mutation.leaseOwner !== leaseOwner ||
    mutation.leaseExpiresAt === null
  ) {
    return null;
  }
  return mutation as ClaimedStorageMutation;
};

export const claimStorageMutation = async ({
  id,
  leaseOwner,
  now = new Date(),
  leaseMs = STORAGE_MUTATION_LEASE_MS,
  resourceKeys = [],
  resolveResourceKeys,
}: {
  id: string;
  leaseOwner: string;
  now?: Date;
  leaseMs?: number;
  resourceKeys?: string[];
  /**
   * Path keys read from current metadata. They are read again once the locks
   * are held, and a rename that finished in between refuses the claim, so a
   * stale path is never what protects the work.
   */
  resolveResourceKeys?: (client: Db) => Promise<string[]>;
}): Promise<ClaimedStorageMutation | null> => {
  const leaseExpiresAt = new Date(now.getTime() + leaseMs);
  const uniqueResources = lockKeys(
    resolveResourceKeys ? await resolveResourceKeys(getDb()) : resourceKeys,
  );
  let claimed: { id: string; leaseToken: bigint } | null;

  try {
    // Resource ownership and the lease must change together.
    // fallow-ignore-next-line complexity
    claimed = await runStorageTransaction(async (tx) => {
      if (uniqueResources.length > 0) {
        await acquireStorageMutationResources(tx, uniqueResources, [id]);
        const held = await tx
          .selectFrom("StorageMutationResource")
          .select("id")
          .where("resourceKey", "in", uniqueResources)
          .where("releasedAt", "is", null)
          .where("mutationId", "!=", id)
          .limit(1)
          .executeTakeFirst();
        if (held) return null;
        if (
          resolveResourceKeys &&
          lockKeys(await resolveResourceKeys(tx)).join("\0") !==
            uniqueResources.join("\0")
        ) {
          return null;
        }
      }

      const rows = (
        await sql<{ id: string; leaseToken: bigint }>`
        UPDATE "StorageMutation"
           SET "status" = 'running',
               "leaseOwner" = ${leaseOwner},
               "leaseToken" = "leaseToken" + 1,
               "leaseExpiresAt" = ${leaseExpiresAt},
               "attemptCount" = "attemptCount" + 1,
               "lastAttemptAt" = ${now},
               "nextAttemptAt" = NULL,
               "lastError" = NULL,
               "updatedAt" = ${now}
         WHERE "id" = ${id}
           AND (
             (
               "status" IN ('prepared', 'retrying')
               AND ("nextAttemptAt" IS NULL OR "nextAttemptAt" <= ${now})
               AND ("leaseExpiresAt" IS NULL OR "leaseExpiresAt" <= ${now})
             )
             OR (
               "status" = 'running'
               AND "leaseExpiresAt" <= ${now}
             )
           )
        RETURNING "id", "leaseToken"
      `.execute(tx)
      ).rows;
      const row = rows[0];
      if (!row) return null;

      // One statement for every key: a per-key loop ran out of transaction
      // time on moves that lock thousands of keys.
      await sql`
        INSERT INTO "StorageMutationResource" (id, "resourceKey", "mutationId", "fenceToken")
        SELECT gen_random_uuid()::text, requested.key, ${id}, ${row.leaseToken}
          FROM unnest(${uniqueResources}::text[]) AS requested(key)
         WHERE NOT EXISTS (
           SELECT 1 FROM "StorageMutationResource" active
            WHERE active."resourceKey" = requested.key
              AND active."releasedAt" IS NULL
         )
      `.execute(tx);
      await tx
        .updateTable("StorageMutationResource")
        .set({ fenceToken: row.leaseToken })
        .where("mutationId", "=", id)
        .where("releasedAt", "is", null)
        .execute();
      return row;
    });
  } catch (error) {
    if (isUniqueViolation(error)) return null;
    if (error instanceof StorageTransactionUnavailableError) {
      await recordStorageMutationClaimFailure(id, error, now).catch(
        () => undefined,
      );
    }
    throw error;
  }

  if (!claimed) return null;

  return readClaimed(id, leaseOwner);
};

const assertFence = async (
  client: Db,
  mutationId: string,
  leaseOwner: string,
  leaseToken: bigint,
) => {
  // Lock the lease row so a concurrent takeover cannot pass its claim predicate
  // between this fence check and the mutation write in the same transaction.
  const fenced = (
    await sql<{ id: string }>`
    SELECT "id"
      FROM "StorageMutation"
     WHERE "id" = ${mutationId}
       AND "leaseOwner" = ${leaseOwner}
       AND "leaseToken" = ${leaseToken}
       AND "leaseExpiresAt" > ${new Date()}
       AND "status" IN ('running', 'metadata_committed', 'finalizing')
     FOR UPDATE NOWAIT
  `.execute(client)
  ).rows;
  if (!fenced[0]) {
    throw new StorageMutationFenceError();
  }
};

type StorageMutationFence = {
  mutationId: string;
  leaseOwner: string;
  leaseToken: bigint;
};

/**
 * Runs one step of a claimed mutation behind its fence. The fence's row lock
 * fails at once while another transaction holds the row, such as a lease
 * renewal waiting on a slow disk. That attempt rolled back, so it is tried
 * again within the admission window instead of stopping the mutation.
 */
const runFencedStorageTransaction = <T>(
  { mutationId, leaseOwner, leaseToken }: StorageMutationFence,
  work: (tx: Db) => Promise<T>,
  {
    ownerUserId,
    client,
  }: {
    ownerUserId?: string;
    client?: StorageTransactionOptions["client"];
  } = {},
) =>
  waitForStorageAdmission(
    (deadline) =>
      runStorageTransaction(
        async (tx) => {
          await assertFence(tx, mutationId, leaseOwner, leaseToken);
          return work(tx);
        },
        { client, deadline },
      ),
    // The mutation holds a lease and may have moved files already.
    { ownerUserId, admitted: true },
  );

export const renewStorageMutationLease = async ({
  id,
  leaseOwner,
  leaseToken,
  now = new Date(),
  leaseMs = STORAGE_MUTATION_LEASE_MS,
}: {
  id: string;
  leaseOwner: string;
  leaseToken: bigint;
  now?: Date;
  leaseMs?: number;
}) => {
  const result = await getDb()
    .updateTable("StorageMutation")
    .set({ leaseExpiresAt: new Date(now.getTime() + leaseMs) })
    .where("id", "=", id)
    .where("leaseOwner", "=", leaseOwner)
    .where("leaseToken", "=", leaseToken)
    .where("status", "in", ["running", "metadata_committed", "finalizing"])
    .where("leaseExpiresAt", ">", now)
    .executeTakeFirst();
  if (result.numUpdatedRows !== 1n) {
    throw new StorageMutationFenceError();
  }
};

export const markStorageMutationStepsApplied = async ({
  mutationId,
  stepIds,
  leaseOwner,
  leaseToken,
}: {
  mutationId: string;
  stepIds: string[];
  leaseOwner: string;
  leaseToken: bigint;
}) =>
  runFencedStorageTransaction(
    { mutationId, leaseOwner, leaseToken },
    async (tx) => {
      const result = await tx
        .updateTable("StorageMutationStep")
        .set((eb) => ({
          status: "applied",
          appliedAt: new Date(),
          attemptCount: eb("attemptCount", "+", 1),
          lastError: null,
        }))
        .where("id", "in", stepIds)
        .where("mutationId", "=", mutationId)
        .executeTakeFirst();
      if (Number(result.numUpdatedRows) !== stepIds.length) {
        throw new Error("Applied storage step is missing from its mutation.");
      }
    },
  );

/**
 * Written down before a rollback moves anything back. When the rollback then
 * stops halfway, the next try does the steps again instead of trusting them.
 */
export const forgetAppliedStorageMutationSteps = (
  fence: StorageMutationFence,
) =>
  runFencedStorageTransaction(fence, (tx) =>
    tx
      .updateTable("StorageMutationStep")
      .set({ status: "pending", appliedAt: null })
      .where("mutationId", "=", fence.mutationId)
      .where("status", "=", "applied")
      .execute(),
  );

export const markStorageMutationStepFailed = async ({
  mutationId,
  stepId,
  leaseOwner,
  leaseToken,
  error,
}: {
  mutationId: string;
  stepId: string;
  leaseOwner: string;
  leaseToken: bigint;
  error: string;
}) =>
  runFencedStorageTransaction({ mutationId, leaseOwner, leaseToken }, (tx) =>
    tx
      .updateTable("StorageMutationStep")
      .set((eb) => ({
        attemptCount: eb("attemptCount", "+", 1),
        lastError: error.slice(0, 4_000),
      }))
      .where("id", "=", stepId)
      .where("mutationId", "=", mutationId)
      .returningAll()
      .executeTakeFirstOrThrow(),
  );

const MIN_TREE_CHUNK_SIZE = 100;
const MAX_TREE_CHUNK_SIZE = 10_000;

/**
 * Every chunk looks through the folder again, so larger chunks finish sooner,
 * but each has to end within the transaction limit on a slow server too. The
 * size follows how long the last chunk took.
 */
const nextTreeChunkSize = (size: number, tookMs: number) => {
  if (tookMs < 500) return Math.min(size * 2, MAX_TREE_CHUNK_SIZE);
  return tookMs > 1_500
    ? Math.max(Math.floor(size / 2), MIN_TREE_CHUNK_SIZE)
    : size;
};

type TreeRun = {
  tree: FolderTreeChange;
  fence: { mutationId: string; leaseOwner: string; leaseToken: bigint };
  afterChunk?: () => Promise<void>;
};

/** Counted with its rows: from the first one on, the change only goes forward. */
const runTreeChunk = (
  { tree, fence }: TreeRun,
  apply: (tx: Db) => Promise<number>,
) =>
  runFencedStorageTransaction(
    fence,
    async (tx) => {
      const count = await apply(tx);
      if (count > 0)
        await tx
          .updateTable("StorageMutation")
          .set((eb) => ({
            metadataOperationsApplied: eb(
              "metadataOperationsApplied",
              "+",
              count,
            ),
          }))
          .where("id", "=", fence.mutationId)
          .execute();
      return count;
    },
    { ownerUserId: tree.ownerUserId },
  );

const applyLargeTree = async (run: TreeRun) => {
  let progress: FolderTreeProgress = { foldersAfter: "" };
  // Starts small, so a slow server never gets stuck on a chunk it can't finish.
  let size = MIN_TREE_CHUNK_SIZE;
  let applied: number;
  do {
    const startedAt = performance.now();
    // A chunk that has to run again starts from where this one did.
    const next = { ...progress };
    applied = await runTreeChunk(run, async (tx) => {
      Object.assign(next, progress);
      return applyFolderTreeRows(tx, run.tree, next, size);
    });
    progress = next;
    size = nextTreeChunkSize(size, performance.now() - startedAt);
    if (applied > 0) await run.afterChunk?.();
  } while (applied > 0);
};

/**
 * Deletes everything inside a folder for good. The bytes kept outside it go
 * before the rows that name them, so an interrupted run finds what is left.
 */
const deleteTree = async (
  run: TreeRun,
  deleteStored: (storageKeys: string[]) => Promise<void>,
) => {
  // No byte goes while the change could still be rolled back.
  await runTreeChunk(run, async () => 1);
  for (;;) {
    const { fileIds, keptKeys } = await findTreeFilesToDelete(
      getDb(),
      run.tree,
      MIN_TREE_CHUNK_SIZE,
    );
    if (fileIds.length === 0) break;
    await deleteStored(keptKeys);
    await runTreeChunk(run, (tx) => deleteTreeFiles(tx, fileIds));
    await run.afterChunk?.();
  }
  while (
    await runTreeChunk(run, (tx) =>
      deleteTreeFolders(tx, run.tree, MIN_TREE_CHUNK_SIZE),
    )
  )
    await run.afterChunk?.();
};

/**
 * Applies the bulk operations of a large mutation, a chunk per transaction,
 * after its disk steps and before its metadata commit. The applied count
 * moves in the same transaction as each chunk, so a retry resumes where the
 * last attempt stopped. Once any chunk lands, the mutation can only go
 * forward: its bytes are where the applied rows point.
 */
export const applyStorageMutationBulkMetadata = async ({
  mutationId,
  ownerUserId,
  intentJson,
  leaseOwner,
  leaseToken,
  deleteStored,
  afterChunk,
}: {
  mutationId: string;
  ownerUserId: string;
  intentJson: unknown;
  leaseOwner: string;
  leaseToken: bigint;
  /** Deletes bytes a folder's files kept outside it. */
  deleteStored: (storageKeys: string[]) => Promise<void>;
  afterChunk?: () => Promise<void>;
}) => {
  const tree = folderTreeOf(intentJson);
  if (tree && isLargeTree(tree)) {
    const run = {
      tree,
      fence: { mutationId, leaseOwner, leaseToken },
      afterChunk,
    };
    await (tree.deletes ? deleteTree(run, deleteStored) : applyLargeTree(run));
  }
  const intent = bulkIntentOf(intentJson);
  if (!intent) return;
  const end = bulkOperationCountOf(intent);
  let finished = end === 0;
  while (!finished) {
    finished = await runFencedStorageTransaction(
      { mutationId, leaseOwner, leaseToken },
      async (tx) => {
        const { metadataOperationsApplied: applied } = await tx
          .selectFrom("StorageMutation")
          .select("metadataOperationsApplied")
          .where("id", "=", mutationId)
          .executeTakeFirstOrThrow();
        const next = Math.min(applied + STORAGE_MUTATION_CHUNK_SIZE, end);
        if (next > applied) {
          const rows = await tx
            .selectFrom("StorageMutationOperation")
            .select("operation")
            .where("mutationId", "=", mutationId)
            .where("ordinal", ">=", applied)
            .where("ordinal", "<", next)
            .orderBy("ordinal")
            .execute();
          if (rows.length !== next - applied) {
            throw new StorageMutationIntentError(
              "Bulk operations are missing.",
            );
          }
          await applyMetadataOperations(
            tx,
            rows.map(
              (row) => row.operation as unknown as StorageMetadataOperation,
            ),
          );
          await tx
            .updateTable("StorageMutation")
            .set({ metadataOperationsApplied: next })
            .where("id", "=", mutationId)
            .execute();
        }
        return next >= end;
      },
      { ownerUserId },
    );
    await afterChunk?.();
  }
};

export const commitStorageMutationMetadata = async <T>({
  mutationId,
  ownerUserId,
  leaseOwner,
  leaseToken,
  callback,
  resultJson,
  changeFeedEntities = null,
  client,
}: {
  mutationId: string;
  ownerUserId: string;
  leaseOwner: string;
  leaseToken: bigint;
  callback: (tx: Db) => Promise<T>;
  resultJson?: (result: T) => JsonValue | undefined;
  /** Limits the change feed to these `type:id` items; null means all. */
  changeFeedEntities?: ReadonlySet<string> | null;
  client?: StorageTransactionOptions["client"];
}): Promise<T> =>
  runFencedStorageTransaction(
    { mutationId, leaseOwner, leaseToken },
    async (tx) => {
      // The committed File row replaces the reservation in the same transaction.
      await tx
        .updateTable("StorageMutation")
        .set({ reservedBytes: null })
        .where("id", "=", mutationId)
        .where("reservedBytes", "is not", null)
        .execute();
      const before = await readStorageItemSnapshot(
        tx,
        mutationId,
        changeFeedEntities,
      );
      const result = await callback(tx);
      const enteredLocked = await appendStorageChanges(tx, {
        mutationId,
        ownerUserId,
        before,
        only: changeFeedEntities,
      });
      if (enteredLocked) await forgetLockedItems(tx, ownerUserId);
      const durableResult = resultJson?.(result);
      const updated = await tx
        .updateTable("StorageMutation")
        .set({
          status: "metadata_committed",
          metadataCommittedAt: new Date(),
          resultJson: toJson(durableResult),
        })
        .where("id", "=", mutationId)
        .where("leaseOwner", "=", leaseOwner)
        .where("leaseToken", "=", leaseToken)
        .where("status", "=", "running")
        .where("leaseExpiresAt", ">", new Date())
        .executeTakeFirst();
      if (updated.numUpdatedRows !== 1n) {
        throw new StorageMutationFenceError();
      }
      return result;
    },
    { ownerUserId, client },
  );

export const beginStorageMutationFinalization = async ({
  mutationId,
  leaseOwner,
  leaseToken,
}: {
  mutationId: string;
  leaseOwner: string;
  leaseToken: bigint;
}) => {
  const now = new Date();
  await runFencedStorageTransaction(
    { mutationId, leaseOwner, leaseToken },
    async (tx) => {
      const result = await tx
        .updateTable("StorageMutation")
        .set({ status: "finalizing" })
        .where("id", "=", mutationId)
        .where("leaseOwner", "=", leaseOwner)
        .where("leaseToken", "=", leaseToken)
        .where("status", "=", "metadata_committed")
        .where("leaseExpiresAt", ">", now)
        .executeTakeFirst();
      if (result.numUpdatedRows !== 1n) {
        throw new StorageMutationFenceError();
      }
      await tx
        .updateTable("StorageMutationResource")
        .set({ releasedAt: now })
        .where("mutationId", "=", mutationId)
        .where("releasedAt", "is", null)
        .execute();
    },
  );
};

export const claimStorageMutationFinalization = async ({
  id,
  leaseOwner,
  now = new Date(),
  leaseMs = STORAGE_MUTATION_LEASE_MS,
}: {
  id: string;
  leaseOwner: string;
  now?: Date;
  leaseMs?: number;
}): Promise<ClaimedStorageMutation | null> => {
  const leaseExpiresAt = new Date(now.getTime() + leaseMs);
  const claimed = (
    await sql<{ id: string; leaseToken: bigint }>`
    UPDATE "StorageMutation"
       SET "status" = 'finalizing',
           "leaseOwner" = ${leaseOwner},
           "leaseToken" = "leaseToken" + 1,
           "leaseExpiresAt" = ${leaseExpiresAt},
           "attemptCount" = "attemptCount" + 1,
           "lastAttemptAt" = ${now},
           "nextAttemptAt" = NULL,
           "lastError" = NULL,
           "updatedAt" = ${now}
     WHERE "id" = ${id}
       AND "status" IN ('metadata_committed', 'finalizing')
       AND ("nextAttemptAt" IS NULL OR "nextAttemptAt" <= ${now})
       AND ("leaseExpiresAt" IS NULL OR "leaseExpiresAt" <= ${now})
    RETURNING "id", "leaseToken"
  `.execute(getDb())
  ).rows;
  if (!claimed[0]) {
    return null;
  }
  await getDb()
    .updateTable("StorageMutationResource")
    .set({ fenceToken: claimed[0].leaseToken, releasedAt: now })
    .where("mutationId", "=", id)
    .where("releasedAt", "is", null)
    .execute();
  return readClaimed(id, leaseOwner);
};

// Entity snapshots and bulk operations name paths; a large mutation clears
// them a chunk of each per transaction so the completing transaction stays
// short. One loop keeps the commits as few as the entity chunks alone.
const clearStorageMutationPaths = async (fence: StorageMutationFence) => {
  const { mutationId } = fence;
  // Each chunk starts after the last entity cleared, so it never rereads the
  // ones before it.
  let after = { entityType: "", entityId: "" };
  let more = true;
  while (more) {
    // The cursor moves only after its chunk commits.
    const { last, deleted } = await runFencedStorageTransaction(
      fence,
      async (tx) => {
        // ARRAY(...) runs the chunk lookup once. As IN (...), a one-row estimate
        // on a fresh table can rerun it for every row while holding the fence.
        const [last] = (
          await sql<{ entityType: string; entityId: string; count: number }>`
        WITH chunk AS (
          SELECT id, "entityType", "entityId" FROM "StorageMutationEntity"
          WHERE "mutationId" = ${mutationId}
            AND ("entityType", "entityId") > (${after.entityType}, ${after.entityId})
            AND ("beforeJson" IS DISTINCT FROM 'null'::jsonb
              OR "afterJson" IS DISTINCT FROM 'null'::jsonb)
          ORDER BY "entityType", "entityId"
          LIMIT ${STORAGE_MUTATION_CHUNK_SIZE}
        ), redacted AS (
          UPDATE "StorageMutationEntity"
          SET "beforeJson" = 'null'::jsonb, "afterJson" = 'null'::jsonb
          WHERE id = ANY(ARRAY(SELECT id FROM chunk))
        )
        SELECT "entityType", "entityId", (SELECT count(*) FROM chunk)::integer AS count
        FROM chunk ORDER BY "entityType" DESC, "entityId" DESC LIMIT 1
      `.execute(tx)
        ).rows;
        const deleted = Number(
          (
            await sql`
        DELETE FROM "StorageMutationOperation"
        WHERE "mutationId" = ${mutationId} AND ordinal = ANY(ARRAY(
          SELECT ordinal FROM "StorageMutationOperation"
          WHERE "mutationId" = ${mutationId}
          ORDER BY ordinal
          LIMIT ${STORAGE_MUTATION_CHUNK_SIZE}
        ))
      `.execute(tx)
          ).numAffectedRows,
        );
        return { last, deleted };
      },
    );
    if (last) after = last;
    more = Math.max(last?.count ?? 0, deleted) === STORAGE_MUTATION_CHUNK_SIZE;
  }
};

/**
 * Set on a change a review rewrote: "undone" when the owner chose Undo, so it
 * ends aborted like a rollback even though it committed the review's metadata.
 */
export const storageReviewOutcomeOf = (intentJson: unknown) => {
  const review = (intentJson as { review?: { outcome?: unknown } } | null)
    ?.review;
  if (!review || typeof review !== "object") return null;
  return review.outcome === "undone" ? ("undone" as const) : ("fixed" as const);
};

export const completeStorageMutation = async ({
  mutationId,
  leaseOwner,
  leaseToken,
  resultJson,
  undone = false,
}: {
  mutationId: string;
  leaseOwner: string;
  leaseToken: bigint;
  resultJson?: JsonValue;
  /** The change was undone after review: it ends aborted and frees its key. */
  undone?: boolean;
}) => {
  const fence = { mutationId, leaseOwner, leaseToken };
  await clearStorageMutationPaths(fence);
  return runFencedStorageTransaction(fence, async (tx) => {
    const completedAt = new Date();
    const completed = await tx
      .updateTable("StorageMutation")
      .set({
        ...(undone
          ? abortedStorageMutationData(
              new StorageMutationRejectedError("STORAGE_MUTATION_ABORTED"),
              "Undone after review.",
              completedAt,
            )
          : {
              status: "succeeded",
              resultJson: toJson(resultJson),
              completedAt,
            }),
        intentJson: sql`jsonb_strip_nulls(jsonb_build_object('redacted', true, 'itemCount', "intentJson"->'tree'->'itemCount'))`,
        leaseOwner: null,
        leaseExpiresAt: null,
        lastError: null,
      })
      .where("id", "=", mutationId)
      .where("leaseOwner", "=", leaseOwner)
      .where("leaseToken", "=", leaseToken)
      .where("leaseExpiresAt", ">", completedAt)
      .executeTakeFirst();
    if (completed.numUpdatedRows !== 1n) {
      throw new StorageMutationFenceError();
    }
    if (undone)
      await releaseAbortedStorageMutation(tx, mutationId, completedAt);
    // Entity snapshots were cleared above, under the same fence.
    await sql`
      WITH redacted_steps AS (
        UPDATE "StorageMutationStep"
        SET "sourceKey" = NULL, "targetKey" = NULL, "expectedChecksum" = NULL,
            "expectedSizeBytes" = NULL, "treeManifestDigest" = NULL,
            "expectedFileStat" = NULL, "updatedAt" = ${completedAt}
        WHERE "mutationId" = ${mutationId}
        RETURNING id
      )
      UPDATE "StorageMutationResource" SET "releasedAt" = ${completedAt}
      WHERE "mutationId" = ${mutationId} AND "releasedAt" IS NULL
    `.execute(tx);
  });
};

const retryStatusForMutation = (
  mutation:
    | Pick<StorageMutationRow, "status" | "metadataCommittedAt">
    | undefined,
) => {
  if (mutation?.metadataCommittedAt) return "finalizing" as const;
  return new Set(["metadata_committed", "finalizing"]).has(
    mutation?.status ?? "",
  )
    ? ("finalizing" as const)
    : ("retrying" as const);
};

export const retryStorageMutation = async ({
  mutationId,
  leaseOwner,
  leaseToken,
  error,
  now = new Date(),
}: {
  mutationId: string;
  leaseOwner: string;
  leaseToken: bigint;
  error: string;
  now?: Date;
}) => {
  const mutation = await getDb()
    .selectFrom("StorageMutation")
    .select(["attemptCount", "status", "metadataCommittedAt"])
    .where("id", "=", mutationId)
    .executeTakeFirst();
  const exponent = Math.min(mutation?.attemptCount ?? 0, 10);
  const nextAttemptAt = new Date(now.getTime() + 2 ** exponent * 1_000);
  const result = await getDb()
    .updateTable("StorageMutation")
    .set({
      status: retryStatusForMutation(mutation),
      leaseOwner: null,
      leaseExpiresAt: null,
      nextAttemptAt,
      lastError: error.slice(0, 4_000),
    })
    .where("id", "=", mutationId)
    .where("leaseOwner", "=", leaseOwner)
    .where("leaseToken", "=", leaseToken)
    .where("leaseExpiresAt", ">", now)
    .executeTakeFirst();
  if (result.numUpdatedRows !== 1n) {
    throw new StorageMutationFenceError();
  }
  // The worker sleeps until the next try it knows of, so tell it about this one.
  await notifyStorageMutationReady();
};

export const requireStorageMutationRecovery = async ({
  mutationId,
  leaseOwner,
  leaseToken,
  error,
}: {
  mutationId: string;
  leaseOwner: string;
  leaseToken: bigint;
  error: string;
}) => {
  const result = await getDb()
    .updateTable("StorageMutation")
    .set({
      status: "recovery_required",
      recoveryRequiredAt: new Date(),
      leaseOwner: null,
      leaseExpiresAt: null,
      nextAttemptAt: null,
      lastError: error.slice(0, 4_000),
    })
    .where("id", "=", mutationId)
    .where("leaseOwner", "=", leaseOwner)
    .where("leaseToken", "=", leaseToken)
    .where("leaseExpiresAt", ">", new Date())
    .executeTakeFirst();
  if (result.numUpdatedRows !== 1n) {
    throw new StorageMutationFenceError();
  }
};

/**
 * Terminal outcome for a mutation rolled back before metadata commit. The
 * idempotency key is freed so a retry of the same request starts fresh.
 */
export const abortStorageMutation = async ({
  mutationId,
  leaseOwner,
  leaseToken,
  rejection,
  error,
}: {
  mutationId: string;
  leaseOwner: string;
  leaseToken: bigint;
  rejection: StorageMutationRejectedError;
  error: string;
}) =>
  runFencedStorageTransaction(
    { mutationId, leaseOwner, leaseToken },
    async (tx) => {
      const abortedAt = new Date();
      const aborted = await tx
        .updateTable("StorageMutation")
        .set(abortedStorageMutationData(rejection, error, abortedAt))
        .where("id", "=", mutationId)
        .where("leaseOwner", "=", leaseOwner)
        .where("leaseToken", "=", leaseToken)
        .where("status", "=", "running")
        .where("metadataCommittedAt", "is", null)
        .where("metadataOperationsApplied", "=", 0)
        .executeTakeFirst();
      if (aborted.numUpdatedRows !== 1n) {
        throw new StorageMutationFenceError();
      }
      await releaseAbortedStorageMutation(tx, mutationId, abortedAt);
    },
  );

// Emptying the trash locks the trashed items it will purge, not the account.
const trashPurgeResourceKeys = async (
  ownerUserId: string,
  intentJson: JsonValue,
) => {
  const items =
    (intentJson as { orderedItems?: Array<{ kind: string; id: string }> })
      .orderedItems ?? [];
  const idsOf = (kind: "file" | "folder") =>
    items.filter((item) => item.kind === kind).map((item) => item.id);
  const [files, folders] = await Promise.all([
    getDb()
      .selectFrom("File")
      .select("storageKey")
      .where("ownerUserId", "=", ownerUserId)
      .where("id", "in", idsOf("file"))
      .execute(),
    getDb()
      .selectFrom("Folder")
      .leftJoin("TrashEntry", "TrashEntry.id", "Folder.trashEntryId")
      .select("TrashEntry.storageRootKey")
      .where("Folder.ownerUserId", "=", ownerUserId)
      .where("Folder.id", "in", idsOf("folder"))
      .execute(),
  ]);
  const folderRoots = folders.map((folder) => folder.storageRootKey);
  if (folderRoots.some((root) => !root)) {
    return [ownerResourceKey(ownerUserId)];
  }
  return [...files.map((file) => file.storageKey), ...folderRoots].map((key) =>
    storagePathResourceKey(ownerUserId, key!),
  );
};

export const prepareStorageMutationParent = async (
  {
    id = randomUUID(),
    kind,
    ownerUserId,
    idempotencyKey,
    requestHash,
    intentJson,
    resourceKeys,
    entities = [],
    originDeviceId,
    handOffToWorker,
  }: {
    id?: string;
    kind: "clear_trash" | "batch_move" | "trash_retention";
    ownerUserId: string;
    idempotencyKey: string;
    requestHash: string;
    intentJson: JsonValue;
    resourceKeys?: string[];
    entities?: StorageMutationEntityInput[];
    originDeviceId?: string | null;
    handOffToWorker?: boolean;
  },
  options: StorageTransactionOptions = {},
) => {
  const prepared = await prepareStorageMutation(
    {
      id,
      kind,
      ownerUserId,
      idempotencyKey,
      requestHash,
      intentJson,
      initialResultJson: { children: [] },
      resourceKeys: resourceKeys ?? [
        ...(kind === "batch_move"
          ? [ownerResourceKey(ownerUserId)]
          : await trashPurgeResourceKeys(ownerUserId, intentJson)),
        `parent:${id}`,
      ],
      steps: [],
      entities,
      originDeviceId,
      handOffToWorker,
    },
    options,
  );
  return prepared;
};

export const recordStorageMutationParentChild = async ({
  parentId,
  childId,
  ordinal,
  result,
  leaseOwner,
  leaseToken,
}: {
  parentId: string;
  childId: string | null;
  ordinal: number;
  result: JsonValue;
  leaseOwner: string;
  leaseToken: bigint;
}) =>
  runFencedStorageTransaction(
    { mutationId: parentId, leaseOwner, leaseToken },
    async (tx) => {
      const parent = await tx
        .selectFrom("StorageMutation")
        .select(["resultJson", "status"])
        .where("id", "=", parentId)
        .executeTakeFirstOrThrow();
      if (parent.status === "succeeded") return;
      const current =
        parent.resultJson && typeof parent.resultJson === "object"
          ? (parent.resultJson as { children?: unknown })
          : {};
      const children = Array.isArray(current.children)
        ? (current.children as Array<{
            ordinal?: number;
            childId?: string | null;
            result?: JsonValue;
          }>)
        : [];
      const next = children.filter((child) => child.ordinal !== ordinal);
      next.push({ ordinal, childId, result: result as JsonValue });
      next.sort((left, right) => (left.ordinal ?? 0) - (right.ordinal ?? 0));
      await tx
        .updateTable("StorageMutation")
        .set({ resultJson: toJson({ children: next }) })
        .where("id", "=", parentId)
        .returning("id")
        .executeTakeFirstOrThrow();
    },
  );

// Parent completion keeps the durable child ledger beside the public summary.
// fallow-ignore-next-line complexity
export const completeStorageMutationParent = async ({
  parentId,
  resultJson,
  leaseOwner,
  leaseToken,
}: {
  parentId: string;
  resultJson: Record<string, JsonValue>;
  leaseOwner: string;
  leaseToken: bigint;
}) => {
  const parent = await getDb()
    .selectFrom("StorageMutation")
    .select("resultJson")
    .where("id", "=", parentId)
    .executeTakeFirst();
  const children =
    parent?.resultJson &&
    typeof parent.resultJson === "object" &&
    !Array.isArray(parent.resultJson) &&
    Array.isArray((parent.resultJson as { children?: unknown }).children)
      ? (parent.resultJson as { children: JsonValue[] }).children
      : [];
  return completeStorageMutation({
    mutationId: parentId,
    leaseOwner,
    leaseToken,
    resultJson: { ...resultJson, children },
  });
};

// Recovery selection supports both normal maintenance and scoped move polling.
// fallow-ignore-next-line complexity
export const listRecoverableStorageMutations = async ({
  now = new Date(),
  take = 100,
  kinds,
  excludeKinds,
}: {
  now?: Date;
  take?: number;
  kinds?: string[];
  excludeKinds?: string[];
} = {}) => {
  let found = getDb()
    .selectFrom("StorageMutation")
    .selectAll()
    .where((eb) =>
      eb.or([
        eb.and([
          eb("status", "in", ["prepared", "retrying"]),
          eb("nextAttemptAt", "<=", now),
        ]),
        // Whoever prepared it is about to run it, so it gets as long as a lease.
        eb.and([
          eb("status", "=", "prepared"),
          eb(
            "updatedAt",
            "<=",
            new Date(now.getTime() - STORAGE_MUTATION_LEASE_MS),
          ),
        ]),
        eb.and([eb("status", "=", "running"), eb("leaseExpiresAt", "<=", now)]),
        // One that can't be claimed yet would only take the place of others.
        eb.and([
          eb("status", "in", ["metadata_committed", "finalizing"]),
          eb.or([
            eb("nextAttemptAt", "is", null),
            eb("nextAttemptAt", "<=", now),
          ]),
          eb.or([
            eb("leaseExpiresAt", "is", null),
            eb("leaseExpiresAt", "<=", now),
          ]),
        ]),
      ]),
    );
  if (kinds?.length) found = found.where("kind", "in", kinds);
  if (excludeKinds?.length) found = found.where("kind", "not in", excludeKinds);
  // What already started goes first, since others may wait for it. Then the
  // owners take turns, so one person's long line never hides somebody else's.
  return withParts(
    getDb(),
    await found
      .orderBy(sql`"attemptCount" = 0`)
      .orderBy(
        sql`row_number() OVER (PARTITION BY "ownerUserId", "attemptCount" = 0 ORDER BY "nextAttemptAt", "createdAt")`,
      )
      .orderBy("nextAttemptAt")
      .orderBy("createdAt")
      .limit(take)
      .execute(),
  );
};

/**
 * When the next mutation of these kinds becomes recoverable without anyone
 * waking the worker: a retry falls due, a lease runs out, or a hand-off goes
 * stale. Null when nothing is waiting.
 */
export const nextStorageMutationDueAt = async ({
  kinds,
  excludeKinds = [],
}: {
  kinds?: string[];
  excludeKinds?: string[];
}) => {
  const unfinished = sql`status IN ('running', 'metadata_committed', 'finalizing')`;
  const [row] = (
    await sql<{
      retryAt: Date | null;
      preparedAt: Date | null;
      leaseEndsAt: Date | null;
    }>`
    SELECT
      min("nextAttemptAt") FILTER (WHERE status <> 'running') AS "retryAt",
      min("updatedAt") FILTER (WHERE status = 'prepared') AS "preparedAt",
      min("leaseExpiresAt") FILTER (WHERE ${unfinished}) AS "leaseEndsAt"
    FROM "StorageMutation"
    WHERE (status IN ('prepared', 'retrying') OR ${unfinished})
      AND (${kinds ?? null}::text[] IS NULL OR kind = ANY(${kinds ?? null}))
      AND kind <> ALL(${excludeKinds})
  `.execute(getDb())
  ).rows;
  if (!row) return null;
  const due = [
    row.retryAt?.getTime(),
    row.preparedAt && row.preparedAt.getTime() + STORAGE_MUTATION_LEASE_MS,
    row.leaseEndsAt?.getTime(),
  ].filter((time) => typeof time === "number");
  return due.length ? new Date(Math.min(...due)) : null;
};

export const listRecentBatchMoveMutations = async ({
  ownerUserId,
  now = new Date(),
  take = 100,
}: {
  ownerUserId: string;
  now?: Date;
  take?: number;
}) =>
  getDb()
    .selectFrom("StorageMutation")
    .select(["id", "status", "intentJson", "resultJson"])
    .where("ownerUserId", "=", ownerUserId)
    .where("kind", "=", "batch_move")
    .where("parentId", "is", null)
    .where((eb) =>
      eb.or([
        eb("status", "in", [
          "prepared",
          "running",
          "retrying",
          "metadata_committed",
          "finalizing",
          "recovery_required",
        ]),
        eb.and([
          eb("status", "in", ["succeeded", "aborted"]),
          eb(
            "completedAt",
            ">=",
            new Date(now.getTime() - 24 * 60 * 60 * 1000),
          ),
        ]),
      ]),
    )
    .orderBy("updatedAt", "desc")
    .limit(take)
    .execute();

/** A change in one of these still needs its rows and files. */
export const BLOCKING_STATUSES = [
  "prepared",
  "running",
  "retrying",
  "metadata_committed",
  "finalizing",
  "recovery_required",
];

const listDirectBlockers = async (entityType: string, entityIds: string[]) =>
  (
    await getDb()
      .selectFrom("StorageMutationEntity as entity")
      .innerJoin(
        "StorageMutation as mutation",
        "mutation.id",
        "entity.mutationId",
      )
      .select(["entity.entityId", "mutation.id", "kind", "status"])
      .where("entity.entityType", "=", entityType)
      .where("entity.entityId", "in", entityIds)
      .where("mutation.status", "in", BLOCKING_STATUSES)
      .execute()
  ).map(({ entityId, ...mutation }) => ({ entityId, mutation }));

const listLegacyBlockers = (ownerUserIds: string[]) =>
  getDb()
    .selectFrom("StorageMutation as mutation")
    .select((eb) => [
      "id",
      "kind",
      "status",
      "ownerUserId",
      holdsWholeDrive(eb).as("global"),
    ])
    .where("kind", "=", "legacy_recovery")
    .where("status", "=", "recovery_required")
    .where((eb) =>
      eb.or([eb("ownerUserId", "in", ownerUserIds), holdsWholeDrive(eb)]),
    )
    .execute();

const holdsWholeDrive = (
  eb: ExpressionBuilder<DB & { mutation: DB["StorageMutation"] }, "mutation">,
) =>
  eb.exists(
    eb
      .selectFrom("StorageMutationResource as held")
      .select("held.id")
      .whereRef("held.mutationId", "=", "mutation.id")
      .where("held.resourceKey", "=", "storage:global-recovery")
      .where("held.releasedAt", "is", null),
  );

export const findBlockingStorageMutationForEntity = async ({
  entityType,
  entityId,
}: {
  entityType: string;
  entityId: string;
}) => {
  const [blocker] = await listBlockingStorageMutationsForEntities({
    entityType,
    entityIds: [entityId],
  });
  return blocker ?? null;
};

/**
 * What checking the file and then its thumbnail would find, in one statement:
 * a change to the file, a recovery that holds its owner, a change to the
 * thumbnail. The first one found goes into the error, so the order matters.
 */
export const findBlockingStorageMutationForThumbnail = ({
  ownerUserId,
  fileId,
  derivativeId,
}: {
  ownerUserId: string;
  fileId: string;
  derivativeId: string | null;
}) =>
  getDb()
    .selectFrom("StorageMutationEntity as entity")
    .innerJoin(
      "StorageMutation as mutation",
      "mutation.id",
      "entity.mutationId",
    )
    .select([
      "mutation.id",
      "kind",
      "status",
      sql<number>`CASE entity."entityType" WHEN 'file' THEN 0 ELSE 2 END`.as(
        "rank",
      ),
    ])
    .where((eb) =>
      eb.or([
        eb.and({ "entity.entityType": "file", "entity.entityId": fileId }),
        ...(derivativeId
          ? [
              eb.and({
                "entity.entityType": "derivative",
                "entity.entityId": derivativeId,
              }),
            ]
          : []),
      ]),
    )
    .where("mutation.status", "in", BLOCKING_STATUSES)
    .unionAll(
      getDb()
        .selectFrom("StorageMutation as mutation")
        .select(["id", "kind", "status", sql<number>`1`.as("rank")])
        .where("kind", "=", "legacy_recovery")
        .where("status", "=", "recovery_required")
        .where((eb) =>
          eb.or([eb("ownerUserId", "=", ownerUserId), holdsWholeDrive(eb)]),
        ),
    )
    .orderBy("rank")
    .limit(1)
    .executeTakeFirst()
    .then(
      async (found) =>
        found ??
        (await listTreeBlockers(getDb(), "file", [fileId]))[0]?.mutation,
    );

type BlockingEntityOwner = { id: string; ownerUserId: string };

const listBlockingEntityOwners = async ({
  entityType,
  entityIds,
}: {
  entityType: string;
  entityIds: string[];
}): Promise<BlockingEntityOwner[]> => {
  const db = getDb();
  switch (entityType) {
    case "file":
      return db
        .selectFrom("File")
        .select(["id", "ownerUserId"])
        .where("id", "in", entityIds)
        .execute();
    case "folder":
      return db
        .selectFrom("Folder")
        .select(["id", "ownerUserId"])
        .where("id", "in", entityIds)
        .execute();
    case "derivative":
      return db
        .selectFrom("MediaDerivative")
        .innerJoin("File", "File.id", "MediaDerivative.fileId")
        .select(["MediaDerivative.id", "File.ownerUserId"])
        .where("MediaDerivative.id", "in", entityIds)
        .execute();
    case "archive":
      return (
        await db
          .selectFrom("ZipArchive")
          .select(["id", "userId"])
          .where("id", "in", entityIds)
          .execute()
      ).map((row) => ({ id: row.id, ownerUserId: row.userId }));
    case "upload_session":
      return db
        .selectFrom("UploadSession")
        .select(["id", "ownerUserId"])
        .where("id", "in", entityIds)
        .execute();
    case "trash_entry":
      return db
        .selectFrom("TrashEntry")
        .select(["id", "ownerUserId"])
        .where("id", "in", entityIds)
        .execute();
    case "version":
      return db
        .selectFrom("FileVersion")
        .select(["id", "ownerUserId"])
        .where("id", "in", entityIds)
        .execute();
    default:
      return [];
  }
};

const listLegacyBlockingMutations = async (owners: BlockingEntityOwner[]) => {
  const ownerIds = Array.from(new Set(owners.map((row) => row.ownerUserId)));
  const mutations = await listLegacyBlockers(ownerIds);
  const global = mutations.find((mutation) => mutation.global);
  const byOwner = new Map(
    mutations.map((mutation) => [mutation.ownerUserId, mutation]),
  );
  return owners
    .map((owner) => ({
      entityId: owner.id,
      mutation: global ?? byOwner.get(owner.ownerUserId),
    }))
    .filter(
      (
        row,
      ): row is { entityId: string; mutation: NonNullable<typeof global> } =>
        Boolean(row.mutation),
    );
};

export const listBlockingStorageMutationsForEntities = async ({
  entityType,
  entityIds,
}: {
  entityType: string;
  entityIds: string[];
}) => {
  if (entityIds.length === 0) return [];
  const direct = await listDirectBlockers(entityType, entityIds);
  const blockedIds = new Set(direct.map((row) => row.entityId));
  const missingIds = entityIds.filter((id) => !blockedIds.has(id));
  if (missingIds.length === 0) return direct;
  direct.push(...(await listTreeBlockers(getDb(), entityType, missingIds)));
  const owners = await listBlockingEntityOwners({
    entityType,
    entityIds: missingIds,
  });
  if (owners.length === 0) return direct;
  return [...direct, ...(await listLegacyBlockingMutations(owners))];
};

export const getStorageMutationHealth = async (
  now = new Date(),
  mutationId?: string,
) => {
  const unfinished = getDb()
    .selectFrom("StorageMutation")
    .select([
      "id",
      "kind",
      "status",
      "ownerUserId",
      "createdAt",
      "lastError",
      "leaseOwner",
    ])
    .where("status", "not in", ["succeeded", "aborted"])
    .orderBy("createdAt")
    .limit(25);
  const [grouped, oldest, active] = await Promise.all([
    getDb()
      .selectFrom("StorageMutation")
      .select((eb) => ["status", eb.fn.countAll().as("mutations")])
      .where("status", "not in", ["succeeded", "aborted"])
      .groupBy("status")
      .execute(),
    getDb()
      .selectFrom("StorageMutation")
      .select(["id", "kind", "status", "ownerUserId", "createdAt"])
      .where("status", "not in", ["succeeded", "aborted"])
      .orderBy("createdAt")
      .limit(1)
      .executeTakeFirst(),
    (mutationId
      ? unfinished.where("id", "=", mutationId)
      : unfinished
    ).execute(),
  ]);
  const steps = await getDb()
    .selectFrom("StorageMutationStep")
    .select(["mutationId", "sourceKey", "targetKey"])
    .where(
      "mutationId",
      "in",
      active.map((mutation) => mutation.id),
    )
    .orderBy("ordinal")
    .execute();
  // Owners see the area and the item's own name, except inside Locked.
  const safeLabel = (storageKey: string) => {
    const parts = storageKey.split("/");
    if (parts.includes(LOCKED_FOLDER_NAME)) return `${parts[0]}/…/Locked item`;
    return parts.length <= 2 ? storageKey : `${parts[0]}/…/${parts.at(-1)}`;
  };
  return {
    counts: Object.fromEntries(
      grouped.map((item) => [item.status, Number(item.mutations)]),
    ),
    oldest: oldest
      ? {
          ...oldest,
          status: oldest.status as StorageMutationStatus,
          ageMs: now.getTime() - oldest.createdAt.getTime(),
        }
      : null,
    active: active.map((mutation) => ({
      id: mutation.id,
      kind: mutation.kind,
      status: mutation.status as StorageMutationStatus,
      ownerUserId: mutation.ownerUserId,
      createdAt: mutation.createdAt,
      ageMs: now.getTime() - mutation.createdAt.getTime(),
      lastError: mutation.lastError && hideLockedPaths(mutation.lastError),
      canRetryNow:
        mutation.leaseOwner === null &&
        (mutation.status === "retrying" || mutation.status === "finalizing"),
      safePathLabels: Array.from(
        new Set(
          steps
            .filter((step) => step.mutationId === mutation.id)
            .flatMap((step) => [step.sourceKey, step.targetKey])
            .filter((key) => key !== null)
            .map(safeLabel),
        ),
      ),
    })),
  };
};

export const retryStorageMutationNow = async (
  mutationId: string,
  client: Db = getDb(),
) => {
  const result = await client
    .updateTable("StorageMutation")
    .set({ nextAttemptAt: new Date(), lastError: null })
    .where("id", "=", mutationId)
    .where("status", "in", ["retrying", "finalizing"])
    .where("leaseOwner", "is", null)
    .executeTakeFirst();
  return result.numUpdatedRows === 1n;
};

export const pruneSucceededStorageMutationResults = async (
  before: Date,
  client: Db = getDb(),
): Promise<number> => {
  const result = await client
    .updateTable("StorageMutation as mutation")
    .set({ resultJson: null })
    .where("status", "=", "succeeded")
    .where("completedAt", "<", before)
    .where((eb) =>
      eb.or([
        eb("parentId", "is", null),
        eb.exists(
          eb
            .selectFrom("StorageMutation as parent")
            .select("parent.id")
            .whereRef("parent.id", "=", "mutation.parentId")
            .where("parent.status", "=", "succeeded"),
        ),
      ]),
    )
    // PostgreSQL writes a new row copy even when the value is unchanged, and
    // older releases cleared results to a JSON null.
    .where("resultJson", "!=", toJson(null))
    .executeTakeFirst();
  return Number(result.numUpdatedRows);
};

const FINISHED_MUTATION_RETENTION_DAYS = 30;
const MUTATION_PRUNE_BATCH = 1_000;
// shortcut: one run deletes at most 100,000 records to stay inside the cleanup
// job's time limit; raise it if an install finishes more than that in 15 minutes.
const MUTATION_PRUNE_MAX_BATCHES = 100;

/**
 * Deletes finished storage changes after 30 days and remembers their keys.
 * It keeps every record something may still read: a change that was reviewed or
 * is linked to an upload, a parent until its children are gone, a child until
 * its parent finished, and the record that an account's folders were made.
 */
export const pruneFinishedStorageMutations = async (
  db: Db = getDb(),
  now = new Date(),
) => {
  const before = new Date(
    now.getTime() - FINISHED_MUTATION_RETENTION_DAYS * 86_400_000,
  );
  let total = 0;
  // Each batch commits alone, so uploads go on beside it and a restart keeps
  // what is done. Parents go in the batch after their last child.
  for (let batch = 0; batch < MUTATION_PRUNE_MAX_BATCHES; batch += 1) {
    // An unfinished trash run looks for earlier permanent deletes of its items,
    // so those records wait until every run has finished.
    const count = Number(
      (
        await sql`
      WITH doomed AS (
        SELECT m.id, m.kind, m.status, m."parentId", m."idempotencyKey"
          FROM "StorageMutation" m
          LEFT JOIN "StorageMutation" p ON p.id = m."parentId"
         WHERE m.status IN ('succeeded', 'aborted')
           AND m."completedAt" < ${before}
           AND m."reviewJson" IS NULL
           AND m."reviewedAt" IS NULL
           AND m.kind <> 'storage_review_keep'
           AND m."idempotencyKey" IS DISTINCT FROM
             'user-storage-provision:' || m."ownerUserId"
           AND (p.id IS NULL OR p.status IN ('succeeded', 'aborted'))
           AND NOT EXISTS (
             SELECT 1 FROM "StorageMutation" c WHERE c."parentId" = m.id)
           AND NOT EXISTS (
             SELECT 1 FROM "UploadSession" u WHERE u."storageMutationId" = m.id)
           AND (m.kind NOT IN ('file_purge', 'folder_purge')
             OR NOT EXISTS (
               SELECT 1 FROM "StorageMutation" run
                WHERE run.kind IN ('clear_trash', 'trash_retention')
                  AND run.status NOT IN ('succeeded', 'aborted')))
         LIMIT ${MUTATION_PRUNE_BATCH}
           FOR UPDATE OF m SKIP LOCKED
      ), used AS (
        INSERT INTO "StorageUsedKey" (key)
        SELECT md5("idempotencyKey")::uuid FROM doomed
         WHERE "idempotencyKey" IS NOT NULL
           AND "parentId" IS NULL
           AND NOT (kind = ANY(${WORKER_STORAGE_MUTATION_KINDS}::text[]))
        UNION
        -- Files uploaded together share the first file's record. The id of each
        -- file comes from its own key, so it stands for that key here.
        SELECT md5(entity."entityId")::uuid
          FROM doomed
          JOIN "StorageMutationEntity" entity ON entity."mutationId" = doomed.id
         WHERE doomed.kind = 'upload_create'
           AND doomed.status = 'succeeded'
           AND entity."entityType" = 'file'
        ON CONFLICT DO NOTHING
      )
      DELETE FROM "StorageMutation" WHERE id IN (SELECT id FROM doomed)`.execute(
          db,
        )
      ).numAffectedRows,
    );
    if (count === 0) break;
    total += count;
  }
  return total;
};
