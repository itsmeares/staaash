import { hashFileWithStat } from "@staaash/db/storage-mutation-executor";
import { StorageMutationConflictError } from "@staaash/db/storage-mutations";
import { StorageAdmissionBusyError } from "@staaash/db/storage-transactions";
import { z } from "zod";

import { filesService } from "@/server/files/service";
import {
  FilesError,
  ResumableCompletionError,
  RevisionConflictError,
} from "@/server/files/errors";
import { jsonError } from "@/server/http/core";
import type { FilesActor } from "@/server/files/types";
import { attachStorageMutationHeader } from "@/server/storage-idempotency";
import { hasCompleteUploadChunkSet } from "@/server/uploads/chunk-protocol";
import { takeRollingChecksum } from "@/server/uploads/rolling-checksum";
import {
  UPLOAD_SESSION_STATUS_COMMITTING,
  UPLOAD_SESSION_STATUS_COMPLETED,
} from "@/server/uploads/session-state";
import {
  beginSessionCommit,
  failAndCleanupResumableSession,
  findActiveResumableSession,
  findCompletedResumableSession,
  findResumableSessionStatus,
  keepSessionCommitAlive,
  recordResumableCommitRecoveryError,
  restoreResumableSessionAfterCommitRollback,
  type ResumableSession,
} from "@/server/uploads/session-service";

const attachResumableMutationHeader = async (
  response: Response,
  uploadSessionId: string,
  ownerUserId: string,
) =>
  attachStorageMutationHeader(
    response,
    `resumable:${uploadSessionId}:complete`,
    ownerUserId,
  );

const completeSchema = z.object({
  expectedChecksum: z
    .string()
    .trim()
    .regex(/^[a-f0-9]{64}$/i),
});

const expectSchema = z.object({
  ifRevision: z.number().int().min(0).optional(),
  ifFileId: z.string().min(1).optional(),
});

type ReplaceExpectation = z.infer<typeof expectSchema>;

const uploadIsComplete = (uploadSession: ResumableSession) => {
  if (uploadSession.receivedBytes !== uploadSession.totalSizeBytes) {
    return false;
  }
  if (
    uploadSession.protocolVersion < 2 ||
    uploadSession.chunkSizeBytes === null
  ) {
    return true;
  }
  return hasCompleteUploadChunkSet({
    completedChunks: uploadSession.completedChunks,
    totalSizeBytes: uploadSession.totalSizeBytes,
    chunkSizeBytes: uploadSession.chunkSizeBytes,
  });
};

const resolveExpectedChecksum = async (
  body: unknown,
  uploadSession: ResumableSession,
): Promise<
  | { expectedChecksum: string | null; errorResponse?: never }
  | { expectedChecksum?: never; errorResponse: Response }
> => {
  if (uploadSession.protocolVersion < 2) {
    return { expectedChecksum: uploadSession.expectedChecksum };
  }

  const parsed = completeSchema.safeParse(body);
  if (!parsed.success) {
    return {
      errorResponse: Response.json(
        { error: "A valid expectedChecksum is required." },
        { status: 400 },
      ),
    };
  }

  const expectedChecksum = parsed.data.expectedChecksum.toLowerCase();
  return { expectedChecksum };
};

/** Answers the staging file's fingerprint, or the response that ends the request. */
const verifyUploadedFile = async (
  uploadSession: ResumableSession,
  expectedChecksum: string | null,
  attempt: Date,
): Promise<{ fileStat: string | null } | Response> => {
  if (!expectedChecksum) return { fileStat: null };

  let read: Awaited<ReturnType<typeof hashFileWithStat>>;
  try {
    const rolled = await takeRollingChecksum(
      uploadSession.id,
      uploadSession.totalSizeBytes,
    );
    // A mismatch reads the whole file before it throws the upload away.
    read = await hashFileWithStat(
      uploadSession.tmpPath,
      rolled === expectedChecksum ? rolled : undefined,
    );
  } catch (error) {
    try {
      await restoreResumableSessionAfterCommitRollback({
        id: uploadSession.id,
        ownerUserId: uploadSession.ownerUserId,
        attempt,
        error: new Error("Could not read staging for checksum verification.", {
          cause: error,
        }),
      });
    } catch (restoreError) {
      await recordResumableCommitRecoveryError({
        id: uploadSession.id,
        ownerUserId: uploadSession.ownerUserId,
        error: restoreError,
      }).catch(() => undefined);
      return Response.json(
        {
          error: "Upload completion requires storage reconciliation.",
          code: "RESUMABLE_COMMIT_AMBIGUOUS",
        },
        { status: 500 },
      );
    }
    return Response.json(
      {
        error: "Could not read uploaded file. Retry completion.",
        code: "UPLOAD_STAGING_READ_FAILED",
      },
      { status: 503, headers: { "retry-after": "1" } },
    );
  }
  if (read.checksum === expectedChecksum) return { fileStat: read.fileStat };

  await failAndCleanupResumableSession({
    id: uploadSession.id,
    ownerUserId: uploadSession.ownerUserId,
    tmpPath: uploadSession.tmpPath,
    attempt,
  });
  return Response.json(
    { error: "Checksum mismatch.", code: "CHECKSUM_MISMATCH" },
    { status: 400 },
  );
};

const ambiguousCommitResponse = async (
  uploadSession: ResumableSession,
  error: unknown,
): Promise<Response> => {
  await recordResumableCommitRecoveryError({
    id: uploadSession.id,
    ownerUserId: uploadSession.ownerUserId,
    error,
  }).catch((recordError) => {
    console.error(
      "[uploads] Failed to record unknown resumable commit outcome.",
      recordError,
    );
  });
  console.error("[uploads] Resumable commit outcome is unknown.", error);
  return Response.json(
    {
      error: "Upload completion requires storage reconciliation.",
      code: "RESUMABLE_COMMIT_AMBIGUOUS",
    },
    { status: 500 },
  );
};

/** Nothing was committed: put the session back so the device can retry. */
const retryLaterResponse = async (
  uploadSession: ResumableSession,
  error: StorageMutationConflictError | StorageAdmissionBusyError,
  attempt: Date,
): Promise<Response> => {
  try {
    await restoreResumableSessionAfterCommitRollback({
      id: uploadSession.id,
      ownerUserId: uploadSession.ownerUserId,
      error,
      attempt,
    });
  } catch (restoreError) {
    return ambiguousCommitResponse(uploadSession, restoreError);
  }

  return Response.json(
    { error: error.message, code: error.code },
    { status: error.status, headers: { "retry-after": "1" } },
  );
};

const storageMutationConflictResponse = async (
  uploadSession: ResumableSession,
  error: StorageMutationConflictError,
  attempt: Date,
): Promise<Response> =>
  error.code === "STORAGE_MUTATION_IN_PROGRESS"
    ? retryLaterResponse(uploadSession, error, attempt)
    : Response.json(
        { error: error.message, code: error.code },
        { status: error.status },
      );

const commitResumableUpload = (
  uploadSession: ResumableSession,
  actor: FilesActor,
  expectedChecksum: string | null,
  expected: ReplaceExpectation,
  stagedFileStat: string | null = null,
  commitAttempt?: Date,
) =>
  filesService.commitResumableUpload({
    ...actor,
    uploadSessionId: uploadSession.id,
    tmpPath: uploadSession.tmpPath,
    folderId: uploadSession.folderId,
    originalName: uploadSession.originalName,
    mimeType: uploadSession.mimeType,
    totalSizeBytes: uploadSession.totalSizeBytes,
    contentChecksum: expectedChecksum,
    stagedFileStat,
    conflictStrategy: uploadSession.conflictStrategy as
      | "fail"
      | "safeRename"
      | "replace",
    clientModifiedAt: uploadSession.clientModifiedAt,
    ...expected,
    commitAttempt,
  });

const commitUploadedFile = async (
  uploadSession: ResumableSession,
  actor: FilesActor,
  expectedChecksum: string | null,
  expected: ReplaceExpectation,
  stagedFileStat: string | null,
  attempt: Date,
): Promise<Response> => {
  try {
    const file = await commitResumableUpload(
      uploadSession,
      actor,
      expectedChecksum,
      expected,
      stagedFileStat,
      attempt,
    );
    return Response.json(file, { status: 201 });
  } catch (error) {
    return commitErrorResponse(uploadSession, error, attempt);
  }
};

/** Each commit failure says whether anything was committed. */
const commitErrorResponse = async (
  uploadSession: ResumableSession,
  error: unknown,
  attempt: Date,
): Promise<Response> => {
  if (error instanceof ResumableCompletionError) {
    return Response.json(
      { error: error.message, code: error.code },
      {
        status: error.status,
        headers:
          error.code === "RESUMABLE_COMMIT_RETRYABLE"
            ? { "retry-after": "1" }
            : undefined,
      },
    );
  }
  // Nothing was committed: the name or revision was refused up front.
  if (error instanceof FilesError || error instanceof RevisionConflictError) {
    await failAndCleanupResumableSession({
      id: uploadSession.id,
      ownerUserId: uploadSession.ownerUserId,
      tmpPath: uploadSession.tmpPath,
      attempt,
    });
    return jsonError(error);
  }
  if (error instanceof StorageMutationConflictError) {
    return storageMutationConflictResponse(uploadSession, error, attempt);
  }
  // Admission refused before any journal entry existed.
  if (error instanceof StorageAdmissionBusyError) {
    return retryLaterResponse(uploadSession, error, attempt);
  }
  return ambiguousCommitResponse(uploadSession, error);
};

/** The finished session, "committing" while recovery runs, or null. */
const findFinishedSession = async (id: string, ownerUserId: string) => {
  const completed = await findCompletedResumableSession(id, ownerUserId);
  if (completed) return completed;
  // A commit cut off by a crash stays "committing" until recovery settles it.
  const current = await findResumableSessionStatus(id, ownerUserId);
  // The commit may have finished between the two lookups: look once more.
  // A finished session whose file was since deleted still finds nothing.
  if (current?.status === UPLOAD_SESSION_STATUS_COMPLETED)
    return findCompletedResumableSession(id, ownerUserId);
  return current?.status === UPLOAD_SESSION_STATUS_COMMITTING
    ? "committing"
    : null;
};

/** A lost reply: the upload already finished, so answer with its file. */
const replayCompletedUpload = async ({
  body,
  actor,
  id,
}: {
  body: unknown;
  actor: FilesActor;
  id: string;
}): Promise<Response> => {
  const completed = await findFinishedSession(id, actor.actorUserId);
  if (completed === "committing") {
    return attachResumableMutationHeader(
      Response.json(
        {
          error: "Upload completion is still recovering. Retry shortly.",
          code: "RESUMABLE_COMMIT_RETRYABLE",
        },
        { status: 503, headers: { "retry-after": "1" } },
      ),
      id,
      actor.actorUserId,
    );
  }
  if (!completed) {
    return Response.json(
      { error: "Upload session not found." },
      { status: 404 },
    );
  }
  const checksum = await resolveExpectedChecksum(body, completed);
  if (checksum.errorResponse) return checksum.errorResponse;
  if (checksum.expectedChecksum !== completed.expectedChecksum) {
    return Response.json(
      { error: "Checksum mismatch.", code: "CHECKSUM_MISMATCH" },
      { status: 400 },
    );
  }
  // The journal's succeeded mutation answers without committing again.
  const file = await commitResumableUpload(
    completed,
    actor,
    checksum.expectedChecksum,
    {},
  );
  return attachResumableMutationHeader(
    Response.json(file, { status: 201 }),
    id,
    actor.actorUserId,
  );
};

/**
 * Verifies the staged bytes and commits them through the journal. Every
 * outcome that leaves the result unclear keeps the staging file and says so.
 */
// Every outcome that leaves the result unclear keeps the staging file.
// fallow-ignore-next-line complexity
export const completeResumableUpload = async ({
  body,
  actor,
  id,
}: {
  /** The parsed JSON body; protocol 1 sessions send none. */
  body: unknown;
  actor: FilesActor;
  id: string;
}): Promise<Response> => {
  const uploadSession = await findActiveResumableSession(id, actor.actorUserId);
  if (!uploadSession) return replayCompletedUpload({ body, actor, id });

  if (!uploadIsComplete(uploadSession)) {
    return Response.json(
      {
        error: "Upload is incomplete.",
        receivedBytes: uploadSession.receivedBytes,
        totalSizeBytes: uploadSession.totalSizeBytes,
      },
      { status: 400 },
    );
  }

  const checksumResult = await resolveExpectedChecksum(body, uploadSession);
  if (checksumResult.errorResponse) return checksumResult.errorResponse;

  let attempt: Date;
  try {
    attempt = await beginSessionCommit({
      id: uploadSession.id,
      ownerUserId: actor.actorUserId,
      expectedChecksum: checksumResult.expectedChecksum,
    });
  } catch (error) {
    if (
      error instanceof Error &&
      error.message === "UPLOAD_SESSION_NOT_RECEIVABLE"
    ) {
      return attachResumableMutationHeader(
        Response.json(
          { error: "Upload session is no longer available." },
          { status: 409 },
        ),
        uploadSession.id,
        actor.actorUserId,
      );
    }
    console.error("[uploads] Could not begin resumable commit.", error);
    return attachResumableMutationHeader(
      Response.json(
        {
          error: "Upload completion is temporarily unavailable.",
          code: "RESUMABLE_COMMIT_RETRYABLE",
        },
        { status: 503, headers: { "retry-after": "1" } },
      ),
      uploadSession.id,
      actor.actorUserId,
    );
  }

  const stopHeartbeat = keepSessionCommitAlive(
    uploadSession.id,
    actor.actorUserId,
  );
  try {
    const verified = await verifyUploadedFile(
      uploadSession,
      checksumResult.expectedChecksum,
      attempt,
    );
    if (verified instanceof Response) return verified;

    return attachResumableMutationHeader(
      await commitUploadedFile(
        uploadSession,
        actor,
        checksumResult.expectedChecksum,
        expectSchema.safeParse(body).data ?? {},
        verified.fileStat,
        attempt,
      ),
      uploadSession.id,
      actor.actorUserId,
    );
  } finally {
    stopHeartbeat();
  }
};
