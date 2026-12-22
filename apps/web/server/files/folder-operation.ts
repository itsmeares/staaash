import { getDb, sql } from "@staaash/db/client";
import { storageMutationRejectionFromResult } from "@staaash/db/storage-mutations";

import type {
  FolderMutationResult,
  FolderOperationResponse,
} from "@/server/files/types";

/**
 * Above this many files and folders, a folder change sent with
 * `Prefer: respond-async` answers 202 and finishes in the background. On a
 * two-core server, a tree this size still finishes in about two seconds in
 * the request.
 */
const BACKGROUND_FOLDER_ITEMS = 2_000;

/** Members the change touches, including the folder itself. */
// Exported for its test.
// fallow-ignore-next-line unused-export
export const countFolderTreeItems = async (
  ownerUserId: string,
  folderId: string,
  idempotencyKey?: string,
) => {
  const db = getDb();
  if (idempotencyKey) {
    const prior = await db
      .selectFrom("StorageMutation")
      .select("id")
      .where("ownerUserId", "=", ownerUserId)
      .where("idempotencyKey", "=", idempotencyKey)
      .executeTakeFirst();
    if (prior) return countJournalItems(prior.id);
  }
  const [row] = (
    await sql<{ items: bigint }>`
    WITH RECURSIVE root AS (
      SELECT id, "deletedAt", "trashEntryId" FROM "Folder"
      WHERE id = ${folderId} AND "ownerUserId" = ${ownerUserId}
    ), tree AS (
      SELECT id FROM root
      UNION
      SELECT child.id FROM "Folder" child JOIN tree ON child."parentId" = tree.id
      CROSS JOIN root
      WHERE child."ownerUserId" = ${ownerUserId}
        AND ((root."deletedAt" IS NULL AND child."deletedAt" IS NULL)
          OR (root."deletedAt" IS NOT NULL
            AND child."trashEntryId" IS NOT DISTINCT FROM root."trashEntryId"))
    )
    SELECT (SELECT count(*) FROM tree)
      + (SELECT count(*) FROM "File" file CROSS JOIN root
          WHERE file."ownerUserId" = ${ownerUserId}
            AND file."folderId" IN (SELECT id FROM tree)
            AND ((root."deletedAt" IS NULL AND file."deletedAt" IS NULL)
              OR (root."deletedAt" IS NOT NULL
                AND file."trashEntryId" IS NOT DISTINCT FROM root."trashEntryId"))) AS items
  `.execute(getDb())
  ).rows;
  return Number(row?.items ?? 0);
};

const readResponse = (resultJson: unknown) => {
  const response = (resultJson as { response?: unknown } | null)?.response;
  return response && typeof response === "object"
    ? (response as FolderMutationResult)
    : undefined;
};

const countJournalItems = async (mutationId: string) => {
  const { items } = await getDb()
    .selectFrom("StorageMutationEntity")
    .select((eb) => eb.fn.countAll().as("items"))
    .where("mutationId", "=", mutationId)
    .where("entityType", "in", ["file", "folder"])
    .whereRef("postRevision", ">", "preRevision")
    .executeTakeFirstOrThrow();
  return Number(items);
};

type OperationMutation = {
  kind: string;
  status: string;
  metadataOperationsApplied: number;
  resultJson: unknown;
};
type OperationBase = Pick<
  FolderOperationResponse,
  "operationId" | "totalCount" | "doneCount"
>;

const mutationOperation = (
  base: OperationBase,
  mutation: OperationMutation,
): FolderOperationResponse => {
  switch (mutation.status) {
    case "preparing":
    case "prepared":
      return { ...base, status: "queued" };
    case "succeeded":
      return {
        ...base,
        status: "succeeded",
        doneCount: base.totalCount,
        response: readResponse(mutation.resultJson),
      };
    case "aborted": {
      const rejection = storageMutationRejectionFromResult(mutation.resultJson);
      return {
        ...base,
        status: "failed",
        error: {
          status: rejection.status,
          code: rejection.code,
          message: rejection.message,
          mutationKind: mutation.kind,
        },
      };
    }
    case "recovery_required":
      return {
        ...base,
        status: "recovery_required",
        error: {
          status: 503,
          code: "STORAGE_RECOVERY_REQUIRED",
          message: "Storage recovery has to check this folder first.",
          mutationKind: mutation.kind,
        },
      };
    default:
      return {
        ...base,
        status: "running",
        doneCount: Math.min(
          mutation.metadataOperationsApplied,
          base.totalCount,
        ),
      };
  }
};

export const readFolderOperation = async (
  operationId: string,
  ownerUserId: string,
): Promise<FolderOperationResponse | null> => {
  const mutation = await getDb()
    .selectFrom("StorageMutation")
    .select([
      "ownerUserId",
      "kind",
      "status",
      "metadataOperationsApplied",
      "resultJson",
    ])
    .where("id", "=", operationId)
    .executeTakeFirst();
  if (!mutation || mutation.ownerUserId !== ownerUserId) return null;
  const totalCount = await countJournalItems(operationId);
  const base = { operationId, totalCount, doneCount: 0 };
  return mutationOperation(base, mutation);
};

/** Accepts a background change only once worker recovery can finish it. */
// Exported for its test.
// fallow-ignore-next-line unused-export
export const startFolderOperation = async ({
  ownerUserId,
  run,
}: {
  ownerUserId: string;
  run: (
    onPrepared: (mutationId: string) => void,
  ) => Promise<FolderMutationResult>;
}) => {
  const mutationId = await new Promise<string>((resolve, reject) => {
    void run(resolve).then(
      () => reject(new Error("The folder change did not prepare a journal.")),
      reject,
    );
  });
  const operation = await readFolderOperation(mutationId, ownerUserId);
  if (!operation) throw new Error("The folder change journal is unavailable.");
  return operation;
};

/**
 * Runs a folder change in the request, or in the background when the caller
 * can wait for it and the tree holds more than BACKGROUND_FOLDER_ITEMS.
 */
export const runFolderChange = async ({
  ownerUserId,
  folderId,
  idempotencyKey,
  background,
  change,
}: {
  ownerUserId: string;
  folderId: string;
  idempotencyKey: string;
  background: boolean;
  change: (
    onPrepared?: (mutationId: string) => void,
  ) => Promise<FolderMutationResult>;
}) => {
  if (
    background &&
    (await countFolderTreeItems(ownerUserId, folderId, idempotencyKey)) >
      BACKGROUND_FOLDER_ITEMS
  ) {
    return {
      operation: await startFolderOperation({ ownerUserId, run: change }),
    };
  }
  return { result: await change() };
};
