import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { lstat } from "node:fs/promises";

import type { JsonValue } from "@staaash/db/client";
import {
  applyStorageMutationIntentMetadata,
  hashStorageMutationRequest,
  prepareStorageMutation,
  type RecoverableStorageMutationIntent,
  type StorageMetadataOperation,
  type StorageMutationEntityInput,
  type StorageMutationKind,
  type StorageMutationStepInput,
  findStorageMutation,
  StorageMutationConflictError,
  StorageMutationRejectedError,
} from "@staaash/db/storage-mutations";
import {
  StorageAdmissionBusyError,
  waitForStorageAdmission,
} from "@staaash/db/storage-transactions";
import {
  assertStorageFilesystemSupported,
  calculateStorageFileChecksum,
  claimAndExecuteStorageMutation,
  resolveMutationStoragePath,
  StorageMutationAmbiguityError,
} from "@staaash/db/storage-mutation-executor";

import type { WorkerStoragePaths } from "./storage-maintenance.js";

export class StorageMutationOwnedError extends Error {
  readonly mutationId: string;

  constructor(mutationId: string, cause?: unknown) {
    super("Durable storage mutation owns generated artifact.", { cause });
    this.name = "StorageMutationOwnedError";
    this.mutationId = mutationId;
  }
}

export const calculateStorageChecksumIfPresent = async (
  filesRoot: string,
  storageKey: string,
) => {
  try {
    return await calculateStorageFileChecksum(filesRoot, storageKey);
  } catch (error) {
    if (!(error instanceof StorageMutationAmbiguityError)) throw error;
    try {
      await lstat(resolveMutationStoragePath(filesRoot, storageKey));
    } catch (stateError) {
      if ((stateError as NodeJS.ErrnoException).code === "ENOENT") {
        return undefined;
      }
    }
    throw error;
  }
};

export const assertWorkerMutationMayStart = async (mutationId: string) => {
  const existing = await findStorageMutation(mutationId);
  if (!existing) return "new" as const;
  if (existing.status === "succeeded") return "succeeded" as const;
  throw new StorageMutationOwnedError(mutationId);
};

export const buildArtifactPublishSteps = ({
  mutationId,
  tmpKey,
  storageKey,
  sizeBytes,
  checksum,
  oldChecksum,
}: {
  mutationId: string;
  tmpKey: string;
  storageKey: string;
  sizeBytes: bigint;
  checksum: string;
  oldChecksum: string | undefined;
}): StorageMutationStepInput[] => {
  if (!oldChecksum) {
    return [
      {
        action: "rename",
        sourceKey: tmpKey,
        targetKey: storageKey,
        expectedNodeType: "file",
        expectedSizeBytes: sizeBytes,
        expectedChecksum: checksum,
      },
    ];
  }
  const fileName = path.posix.basename(storageKey);
  const incomingKey = `tmp/incoming/${mutationId}/${fileName}`;
  const backupKey = `tmp/backup/${mutationId}/${fileName}`;
  return [
    {
      action: "rename",
      sourceKey: tmpKey,
      targetKey: incomingKey,
      expectedNodeType: "file",
      expectedSizeBytes: sizeBytes,
      expectedChecksum: checksum,
    },
    {
      action: "rename",
      sourceKey: storageKey,
      targetKey: backupKey,
      expectedNodeType: "file",
      expectedChecksum: oldChecksum,
    },
    {
      action: "rename",
      sourceKey: incomingKey,
      targetKey: storageKey,
      expectedNodeType: "file",
      expectedSizeBytes: sizeBytes,
      expectedChecksum: checksum,
    },
    {
      action: "delete_file",
      targetKey: backupKey,
      expectedNodeType: "file",
      expectedChecksum: oldChecksum,
    },
  ];
};

type WorkerStorageMutationArgs = {
  mutationId?: string;
  kind: StorageMutationKind;
  ownerUserId: string;
  idempotencyKey?: string;
  metadataOperations: StorageMetadataOperation[];
  steps: StorageMutationStepInput[];
  entities?: StorageMutationEntityInput[];
  storagePaths: Pick<WorkerStoragePaths, "filesRoot">;
  details?: Record<string, unknown>;
  parentId?: string | null;
  resultJson?: JsonValue;
  requestHashPayload?: unknown;
  resourceKeys?: string[];
  readStorageKeys?: string[];
  signal?: AbortSignal;
};

const resolvePrepareFailure = async ({
  error,
  mutationId,
  kind,
  ownerUserId,
  requestHash,
}: Pick<WorkerStorageMutationArgs, "kind" | "ownerUserId"> & {
  error: unknown;
  mutationId: string;
  requestHash: string;
}): Promise<never> => {
  let existing;
  try {
    existing = await findStorageMutation(mutationId);
  } catch {
    throw new StorageMutationOwnedError(mutationId, error);
  }
  if (
    existing?.kind === kind &&
    existing.ownerUserId === ownerUserId &&
    existing.requestHash === requestHash
  ) {
    throw new StorageMutationOwnedError(existing.id, error);
  }
  throw error;
};

const executePreparedMutation = async ({
  prepared,
  storagePaths,
  resultJson,
}: {
  prepared: Awaited<ReturnType<typeof prepareStorageMutation>>;
  storagePaths: WorkerStorageMutationArgs["storagePaths"];
  resultJson?: JsonValue;
}) => {
  if (prepared.replayed) {
    if (prepared.mutation.status === "succeeded") return prepared.mutation;
    throw new StorageMutationOwnedError(prepared.mutation.id);
  }
  try {
    await claimAndExecuteStorageMutation({
      mutationId: prepared.mutation.id,
      filesRoot: storagePaths.filesRoot,
      leaseOwner: `worker:${os.hostname()}:${process.pid}:${randomUUID()}`,
      commitMetadata: (tx) =>
        applyStorageMutationIntentMetadata(tx, prepared.mutation.intentJson),
      resultJson: () => resultJson,
    });
  } catch (error) {
    // Rolled back and let go, so nothing owns it any more.
    if (error instanceof StorageMutationRejectedError) throw error;
    throw new StorageMutationOwnedError(prepared.mutation.id, error);
  }
  return prepared.mutation;
};

export const runWorkerStorageMutation = async ({
  mutationId = randomUUID(),
  kind,
  ownerUserId,
  idempotencyKey,
  metadataOperations,
  steps,
  entities,
  storagePaths,
  details = {},
  parentId,
  resultJson,
  requestHashPayload,
  resourceKeys,
  readStorageKeys,
  signal,
}: WorkerStorageMutationArgs) => {
  const { ignoresCase } = await assertStorageFilesystemSupported(
    storagePaths.filesRoot,
  );
  const intent: RecoverableStorageMutationIntent = {
    version: 1,
    metadataOperations,
    ...details,
  };
  const requestHash = hashStorageMutationRequest(
    requestHashPayload ?? { kind, ownerUserId, intent, steps, entities },
  );
  let prepared: Awaited<ReturnType<typeof prepareStorageMutation>>;
  try {
    prepared = await waitForStorageAdmission(
      (deadline) =>
        prepareStorageMutation(
          {
            id: mutationId,
            parentId,
            kind,
            ownerUserId,
            idempotencyKey,
            requestHash,
            intentJson: intent as unknown as JsonValue,
            steps,
            entities,
            // Without explicit keys, the journal locks the step paths.
            resourceKeys: resourceKeys ?? (parentId ? [] : undefined),
            readStorageKeys,
            namesIgnoreCase: ignoresCase,
          },
          { deadline, signal },
        ),
      {
        signal,
        retryable: (error) =>
          error instanceof StorageAdmissionBusyError ||
          (error instanceof StorageMutationConflictError &&
            error.code === "STORAGE_MUTATION_IN_PROGRESS" &&
            error.mutationId !== mutationId),
      },
    );
  } catch (error) {
    return resolvePrepareFailure({
      error,
      mutationId,
      kind,
      ownerUserId,
      requestHash,
    });
  }
  return executePreparedMutation({ prepared, storagePaths, resultJson });
};
