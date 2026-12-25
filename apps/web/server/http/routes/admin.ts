import {
  ALL_SUPPORTED_JOB_KINDS,
  FILE_VERSION_RETENTION_JOB_KIND,
  RESTORE_RECONCILE_JOB_KIND,
  STAGING_CLEANUP_JOB_KIND,
  TRASH_RETENTION_JOB_KIND,
  UPDATE_CHECK_JOB_KIND,
  cancelBackgroundJob,
  dismissBackgroundJob,
  retryBackgroundJob,
} from "@staaash/db/jobs";
import {
  notifyStorageMutationReady,
  retryStorageMutationNow,
} from "@staaash/db/storage-mutations";
import { validator } from "hono/validator";
import { z } from "zod";

import {
  enqueueAdminRestoreReconciliation,
  getAdminIntegritySummary,
} from "@/server/admin/integrity";
import {
  enqueueAdminJob,
  getAdminJobEvents,
  getAdminProblemJobIds,
  getAdminJobRuns,
} from "@/server/admin/jobs";
import { saveSystemSettings } from "@/server/admin/settings";
import { startStorageReviewChoice } from "@/server/admin/storage-review";
import { getAdminUpdateCheckJob, getUpdateState } from "@/server/admin/updates";
import { backupSettingsSchema } from "@/server/admin/backup-settings";
import { saveBackupSettings, setBackupDrive } from "@/server/admin/backups";
import { requestBackupCheck, requestBackupRun } from "@staaash/db/backups";
import { env } from "@/lib/env";
import { issueOidcInvite } from "@/server/auth/oidc";
import { adminUpdateUserInputSchema } from "@/server/auth/schema";
import { authService } from "@/server/auth/service";
import {
  httpError,
  requireOwner,
  requireUser,
  router,
  jsonInput,
} from "@/server/http/core";
import { lockedService } from "@/server/locked/service";
import { getBaseUrl } from "@/server/request";

// Owner-only routes for the bundled web UI. They are not part of the public
// API contract, so they stay out of openapi.json.

const jobFailure = (fallback: string) => (error: unknown) => {
  throw httpError(
    400,
    "JOB_ACTION_FAILED",
    error instanceof Error ? error.message : fallback,
  );
};

const DecimalBytes = z
  .string()
  .regex(/^\d+$/, "Storage limit must be a non-negative integer string.")
  .nullish()
  .transform((value) => (value == null ? null : BigInt(value)));

const OptionalString = z
  .string()
  .nullish()
  .transform((value) => value ?? undefined);

const CreateUserBody = z.object({
  email: z.string().default(""),
  signInWith: z.enum(["password", "oidc"]).default("password"),
  temporaryPassword: OptionalString,
  confirmTemporaryPassword: OptionalString,
  generateTemporaryPassword: z.boolean().default(false),
  storageLimitBytes: DecimalBytes,
  isAdmin: z.boolean().default(false),
  requirePasswordChange: z.boolean().default(true),
});

// A field left out stays as it is.
const UpdateUserBody = z.object({
  email: z.string().optional(),
  displayName: z.string().nullable().optional(),
  storageLimitBytes: DecimalBytes.optional(),
  isAdmin: z.boolean().optional(),
});

const PasswordResetBody = z.object({
  temporaryPassword: OptionalString,
  confirmTemporaryPassword: OptionalString,
  generateTemporaryPassword: z.boolean().default(true),
  requirePasswordChange: z.boolean().default(true),
  deletePasskeys: z.boolean().default(false),
});

const DeleteUserBody = z.object({ email: z.string().default("") });

const ResumeDeleteBody = z.object({
  includeUnknown: z.boolean().default(false),
});

const jobKindQuery = validator("query", (value) =>
  z.object({ kind: z.enum(ALL_SUPPORTED_JOB_KINDS) }).parse(value),
);
const JobIdQuery = z.object({ jobId: z.string().trim().min(1) });

const BackupDriveBody = z.object({
  name: z.string().min(1),
  enabled: z.boolean(),
});

/** Jobs an admin can start by hand, besides the restore check. */
const RUNNABLE_KINDS = new Set<string>([
  STAGING_CLEANUP_JOB_KIND,
  TRASH_RETENTION_JOB_KIND,
  FILE_VERSION_RETENTION_JOB_KIND,
  UPDATE_CHECK_JOB_KIND,
]);
const RunJobBody = z.object({ kind: z.enum(ALL_SUPPORTED_JOB_KINDS) });

const userView = <User extends { storageLimitBytes: bigint | null }>(
  user: User,
) => ({
  ...user,
  storageLimitBytes: user.storageLimitBytes?.toString() ?? null,
});

const queued = (created: boolean, done: string, already: string) =>
  created ? done : already;

const admin = router().basePath("/api/admin");
admin.use("*", requireUser, requireOwner);

export const adminRoutes = admin
  .get("/integrity", async (c) => c.json(await getAdminIntegritySummary()))
  .post("/integrity", async (c) => {
    const result = await enqueueAdminRestoreReconciliation(
      c.var.session.user.id,
    );
    return c.json({
      message: queued(
        result.created,
        "Restore check queued.",
        "A restore check is already queued or running.",
      ),
      jobId: result.job.id,
      runId: result.run?.id ?? null,
    });
  })
  .post("/storage/mutations/:mutationId/retry", async (c) => {
    if (await retryStorageMutationNow(c.req.param("mutationId"))) {
      await notifyStorageMutationReady();
    }
    return c.json({ ok: true as const });
  })
  .post(
    "/storage/mutations/:mutationId/review",
    jsonInput(
      z.object({
        choice: z.enum(["finish", "keep", "undo", "remove", "retry"]),
        seen: z.string().max(100).nullable(),
      }),
    ),
    async (c) =>
      c.json({
        result: await startStorageReviewChoice(
          c.req.param("mutationId"),
          c.req.valid("json"),
          c.var.session.user.id,
        ),
      }),
  )
  .get("/jobs", jobKindQuery, async (c) => {
    const { kind } = c.req.valid("query");
    return c.json(await getAdminJobRuns(kind));
  })
  .get("/jobs/problem-targets", jobKindQuery, async (c) => {
    const { kind } = c.req.valid("query");
    return c.json({ ids: await getAdminProblemJobIds(kind) });
  })
  .post("/jobs/run", jsonInput(RunJobBody), async (c) => {
    const { kind } = c.req.valid("json");
    if (kind !== RESTORE_RECONCILE_JOB_KIND && !RUNNABLE_KINDS.has(kind))
      throw httpError(400, "INVALID_JOB_KIND", "Unhandled job kind.");
    const result =
      kind === RESTORE_RECONCILE_JOB_KIND
        ? await enqueueAdminRestoreReconciliation(c.var.session.user.id)
        : await enqueueAdminJob(kind);
    return c.json({
      message: queued(
        result.created,
        "Job queued.",
        "Job already queued or running.",
      ),
      jobId: result.job.id,
    });
  })
  .post("/jobs/:jobId/cancel", async (c) => {
    const job = await cancelBackgroundJob({
      jobId: c.req.param("jobId"),
      actorUserId: c.var.session.user.id,
    }).catch(jobFailure("Failed to cancel job."));
    return c.json({ message: "Job cancelled.", jobId: job.id });
  })
  .post("/jobs/:jobId/dismiss", async (c) => {
    const job = await dismissBackgroundJob({
      jobId: c.req.param("jobId"),
      actorUserId: c.var.session.user.id,
    }).catch(jobFailure("Failed to dismiss job."));
    return c.json({
      message: job.actionApplied
        ? "Job dismissed."
        : "This job has already changed.",
      jobId: job.id,
      actionApplied: job.actionApplied,
      status: job.status,
    });
  })
  .post("/jobs/:jobId/retry", async (c) => {
    const job = await retryBackgroundJob({
      jobId: c.req.param("jobId"),
      actorUserId: c.var.session.user.id,
      failedOnly: c.req.query("failedOnly") === "1",
    }).catch(jobFailure("Failed to retry job."));
    return c.json({
      message: job.actionApplied
        ? "Job queued for retry."
        : "This job has already changed.",
      jobId: job.id,
      actionApplied: job.actionApplied,
      status: job.status,
    });
  })
  .get("/jobs/:jobId/events", async (c) => {
    const events = await getAdminJobEvents(c.req.param("jobId"));
    return c.json({
      items: events.map((event) => ({
        ...event,
        createdAt: event.createdAt.toISOString(),
      })),
    });
  })
  .get(
    "/updates/check",
    validator("query", (value) => JobIdQuery.parse(value)),
    async (c) => {
      const job = await getAdminUpdateCheckJob(c.req.valid("query").jobId);
      if (!job) {
        throw httpError(404, "JOB_NOT_FOUND", "Update check job not found.");
      }
      return c.json({
        job: { id: job.id, status: job.status, lastError: job.lastError },
        updateState: await getUpdateState(),
      });
    },
  )
  .post("/updates/check", async (c) => {
    const result = await enqueueAdminJob(UPDATE_CHECK_JOB_KIND);
    return c.json({
      message: queued(
        result.created,
        "Update check queued.",
        "An active update check is already queued or running.",
      ),
      jobId: result.job.id,
    });
  })
  .put("/settings", jsonInput(z.record(z.string(), z.string())), async (c) => {
    const result = await saveSystemSettings(c.req.valid("json"));
    return c.json(result, result.fieldErrors ? 400 : 200);
  })
  .put("/backups/settings", jsonInput(backupSettingsSchema), async (c) => {
    await saveBackupSettings(c.req.valid("json"));
    return c.json({ ok: true as const });
  })
  .put("/backups/drive", jsonInput(BackupDriveBody), async (c) => {
    const { name, enabled } = c.req.valid("json");
    await setBackupDrive(name, enabled);
    return c.json({ ok: true as const });
  })
  .post("/backups/check", async (c) => {
    await requestBackupCheck();
    return c.json({ ok: true as const });
  })
  .post("/backups/run", async (c) => {
    await requestBackupRun();
    return c.json({ ok: true as const });
  })
  .post("/users", jsonInput(CreateUserBody), async (c) => {
    const result = await authService.createUser(
      c.var.session.user.id,
      c.req.valid("json"),
    );
    return c.json(
      {
        user: userView(result.user),
        temporaryPassword: result.temporaryPassword,
        // No password means the account joins through a one-time link.
        inviteUrl:
          env.oidc && !result.user.hasPassword
            ? await issueOidcInvite(env.oidc, result.user.id)
            : null,
      },
      201,
    );
  })
  .post("/users/:userId/oidc-invite", async (c) => {
    const user = await authService.requireOidcInvitable(
      c.var.session.user.id,
      c.req.param("userId"),
    );
    return c.json({
      email: user.email,
      inviteUrl: await issueOidcInvite(env.oidc!, user.id),
    });
  })
  .post("/users/:userId/oidc-disconnect", async (c) => {
    await authService.disconnectUserOidc(
      c.var.session.user.id,
      c.req.param("userId"),
    );
    return c.json({ ok: true as const });
  })
  .post("/users/:userId/two-step/off", async (c) => {
    await authService.turnOffUserTwoStep(
      c.var.session.user.id,
      c.req.param("userId"),
    );
    return c.json({ ok: true as const });
  })
  .patch("/users/:userId", jsonInput(UpdateUserBody), async (c) => {
    const user = await authService.updateUser(
      c.var.session.user.id,
      c.req.param("userId"),
      adminUpdateUserInputSchema.parse(c.req.valid("json")),
    );
    return c.json({ user: userView(user) });
  })
  .post(
    "/users/:userId/password-reset",
    jsonInput(PasswordResetBody),
    async (c) => {
      const body = c.req.valid("json");
      const result = await authService.resetTemporaryPassword(
        c.var.session.user.id,
        c.req.param("userId"),
        body,
      );
      return c.json({
        user: userView(result.user),
        temporaryPassword: result.temporaryPassword,
        signInUrl: new URL("/", getBaseUrl(c.req.raw.headers)).toString(),
      });
    },
  )
  .post("/users/:userId/turn-off", async (c) => {
    await authService.turnOffUser(c.var.session.user.id, c.req.param("userId"));
    return c.json({ ok: true as const });
  })
  .post("/users/:userId/turn-on", async (c) => {
    await authService.turnOnUser(c.var.session.user.id, c.req.param("userId"));
    return c.json({ ok: true as const });
  })
  .post("/users/:userId/delete", jsonInput(DeleteUserBody), async (c) => {
    await authService.deleteUser(
      c.var.session.user.id,
      c.req.param("userId"),
      c.req.valid("json").email,
    );
    return c.json({ ok: true as const });
  })
  .post(
    "/users/:userId/delete/resume",
    jsonInput(ResumeDeleteBody),
    async (c) => {
      await authService.resumeDelete(
        c.var.session.user.id,
        c.req.param("userId"),
        c.req.valid("json"),
      );
      return c.json({ ok: true as const });
    },
  )
  .post("/users/:userId/delete/keep", async (c) => {
    await authService.keepAccount(c.var.session.user.id, c.req.param("userId"));
    return c.json({ ok: true as const });
  })
  .post("/users/:userId/locked-pin/clear", async (c) => {
    await lockedService.clearPin(c.var.session.user.id, c.req.param("userId"));
    return c.json({ ok: true as const });
  })
  .delete("/users/:userId/sessions", async (c) => {
    await authService.revokeAllUserSessions(
      c.var.session.user.id,
      c.req.param("userId"),
      c.var.session.id,
    );
    return c.json({ ok: true as const });
  })
  .delete("/users/:userId/sessions/:sessionId", async (c) => {
    await authService.revokeUserSession(
      c.var.session.user.id,
      c.req.param("userId"),
      c.req.param("sessionId"),
      c.var.session.id,
    );
    return c.json({ ok: true as const });
  });
