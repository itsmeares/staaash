import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import {
  access,
  mkdir,
  readFile,
  rename,
  rm,
  utimes,
  writeFile,
} from "node:fs/promises";

import { getDb, getPostgresPool } from "@staaash/db/client";
import {
  OPEN_SESSION_LIMITS,
  TERMINAL_BACKLOG_LIMITS,
  UPLOAD_COMMIT_HEARTBEAT_MS,
  UPLOAD_COMMIT_STALE_MS,
  UPLOAD_TERMINAL_RETENTION_MS,
} from "@staaash/db/upload-sessions";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  inject,
  it,
  vi,
} from "vite-plus/test";

import { getRequestSession } from "@/server/auth/guards";
import { toSettingsValues } from "@/server/admin/settings-schema";
import { createUploadDeadline } from "@/server/uploads";
import { app } from "@/server/http/app";
import { FilesError, ResumableCompletionError } from "@/server/files/errors";
import {
  createFilesRepository,
  type FilesRepository,
} from "@/server/files/repository";
import { createFilesService } from "@/server/files/service";
import { buildFileStorageKey } from "@/server/files/storage-layout";
import { getStoragePath, getStorageRoot } from "@/server/storage";
import {
  type commitResumableUploadWithLock as commitResumableStorageUpload,
  ResumableStorageCommitError,
} from "@/server/storage-mutations";
import { getUserStorageUsed, withUserQuotaWrite } from "@/server/user-storage";
import {
  reserveResumableSession,
  UploadAdmissionError,
} from "@/server/uploads/admission";
import {
  beginSessionCommit,
  cancelAndCleanupResumableSession,
  completeResumableSessionWithFile,
  createResumableSession,
  failAndCleanupResumableSession,
  keepSessionCommitAlive,
  restoreResumableSessionAfterCommitRollback,
  writeAndRecordUploadChunk,
} from "@/server/uploads/session-service";
import { assertIsolatedPostgresTestTarget } from "../../vitest.postgres.global";
import { cleanupUploadSessionLifecycle } from "../../../worker/src/handlers/staging-cleanup.js";
import { countRows } from "../count-rows.test-helper";

vi.mock("@/server/auth/guards", () => ({
  getRequestSession: vi.fn(),
}));

const db = getDb();
const storageRoot = getStorageRoot();
const tmpRoot = path.join(storageRoot, "tmp");
const fixedNow = new Date("2030-07-20T12:00:00.000Z");
const futureExpiry = new Date(fixedNow.getTime() + 60 * 60 * 1000);

const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((complete) => {
    resolve = complete;
  });
  return { promise, resolve };
};

const storagePaths = {
  filesRoot: storageRoot,
  tmpRoot,
  heartbeatPath: path.join(tmpRoot, "worker-heartbeat.json"),
  pendingDeleteRoot: path.join(tmpRoot, "pending-delete"),
  uploadStagingTtlMs: 2 * 60 * 60 * 1000,
};

const assertTestIsolation = () => {
  const databaseName = inject("postgresDatabaseName");
  const databaseUrl = inject("postgresDatabaseUrl");
  expect(process.env.UPLOAD_LOCATION).toBe(inject("postgresStorageRoot"));
  assertIsolatedPostgresTestTarget({ databaseUrl, databaseName });
};

const createUser = async (storageLimitBytes: bigint | null = null) => {
  const id = randomUUID();
  return db
    .insertInto("User")
    .values({
      id,
      email: `${id}@upl-01.test`,
      storageId: `storage-${id}`,
      passwordHash: "test-only",
      storageLimitBytes,
    })
    .returningAll()
    .executeTakeFirstOrThrow();
};

const setLimits = async ({
  maxUploadBytes = 1_000n,
  perUserBytes = 1_000n,
  instanceBytes = 10_000n,
}: {
  maxUploadBytes?: bigint;
  perUserBytes?: bigint;
  instanceBytes?: bigint;
} = {}) =>
  db
    .updateTable("SystemSettings")
    .set({
      maxUploadBytes,
      resumableMaxReservedBytesPerUser: perUserBytes,
      resumableMaxReservedBytesInstance: instanceBytes,
    })
    .where("id", "=", "singleton")
    .returningAll()
    .executeTakeFirstOrThrow();

const reserve = async ({
  ownerUserId,
  sizeBytes,
  id = randomUUID(),
  expiresAt = futureExpiry,
}: {
  ownerUserId: string;
  sizeBytes: number;
  id?: string;
  expiresAt?: Date;
}) =>
  reserveResumableSession({
    id,
    ownerUserId,
    folderId: null,
    originalName: `${id}.bin`,
    mimeType: "application/octet-stream",
    totalSizeBytes: sizeBytes,
    expectedChecksum: null,
    protocolVersion: 2,
    chunkSizeBytes: Math.min(sizeBytes, 5),
    tmpPath: path.join(tmpRoot, `${id}.upload`),
    conflictStrategy: "safeRename",
    expiresAt,
  });

const expectOneAdmission = async (operations: Array<Promise<unknown>>) => {
  const results = await Promise.allSettled(operations);
  expect(
    results.filter((result) => result.status === "fulfilled"),
  ).toHaveLength(1);
  expect(results.filter((result) => result.status === "rejected")).toHaveLength(
    1,
  );
  return results;
};

const expectAdmissionCode = async (
  operation: Promise<unknown>,
  code: UploadAdmissionError["code"],
) => {
  await expect(operation).rejects.toMatchObject({
    name: "UploadAdmissionError",
    code,
  });
};

const createTerminalSession = async ({
  ownerUserId,
  status = "failed",
  sizeBytes = 10,
  terminalAt = fixedNow,
  stagingReleasedAt = null,
  withChunk = false,
  withFile = false,
}: {
  ownerUserId: string;
  status?: "completed" | "failed" | "cancelled" | "expired";
  sizeBytes?: number;
  terminalAt?: Date;
  stagingReleasedAt?: Date | null;
  withChunk?: boolean;
  withFile?: boolean;
}) => {
  const id = randomUUID();
  const tmpPath = path.join(tmpRoot, `${id}.upload`);
  if (withFile) await writeFile(tmpPath, Buffer.alloc(sizeBytes, 1));
  await db
    .insertInto("UploadSession")
    .values({
      id,
      ownerUserId,
      folderId: null,
      originalName: `${id}.bin`,
      mimeType: "application/octet-stream",
      totalSizeBytes: BigInt(sizeBytes),
      receivedBytes: withChunk ? BigInt(sizeBytes) : 0n,
      protocolVersion: 2,
      chunkSizeBytes: BigInt(sizeBytes),
      tmpPath,
      conflictStrategy: "safeRename",
      status,
      expiresAt: terminalAt,
      terminalAt,
      stagingReleasedAt,
    })
    .execute();
  if (withChunk)
    await db
      .insertInto("UploadChunk")
      .values({
        sessionId: id,
        chunkIndex: 0,
        startByte: 0n,
        endByte: BigInt(sizeBytes - 1),
        sizeBytes: BigInt(sizeBytes),
      })
      .execute();
  return { id, tmpPath };
};

/** Many one-byte sessions at once, for tests that fill the fixed caps. */
const seedSessions = async ({
  ownerUserIds,
  count,
  status = "created",
  terminalAt = null,
  withChunk = false,
}: {
  ownerUserIds: string[];
  count: number;
  status?: "created" | "completed" | "failed";
  terminalAt?: Date | null;
  withChunk?: boolean;
}) => {
  const rows = Array.from({ length: count }, (_, index) => {
    const id = randomUUID();
    return {
      id,
      ownerUserId: ownerUserIds[index % ownerUserIds.length]!,
      folderId: null,
      originalName: `${id}.bin`,
      mimeType: "application/octet-stream",
      totalSizeBytes: 1n,
      receivedBytes: withChunk ? 1n : 0n,
      protocolVersion: 2,
      chunkSizeBytes: 1n,
      tmpPath: path.join(tmpRoot, `${id}.upload`),
      conflictStrategy: "safeRename",
      status,
      expiresAt: terminalAt ?? futureExpiry,
      terminalAt,
      stagingReleasedAt: terminalAt,
    };
  });
  // One statement takes at most 65,535 values.
  while (rows.length > 0) {
    const batch = rows.splice(0, 1_000);
    await db.insertInto("UploadSession").values(batch).execute();
    if (!withChunk) continue;
    await db
      .insertInto("UploadChunk")
      .values(
        batch.map((row) => ({
          sessionId: row.id,
          chunkIndex: 0,
          startByte: 0n,
          endByte: 0n,
          sizeBytes: 1n,
        })),
      )
      .execute();
  }
};

const filesRepo = createFilesRepository();

const getCommittedTarget = async ({
  ownerUserId,
  ownerStorageId,
  name,
}: {
  ownerUserId: string;
  ownerStorageId: string;
  name: string;
}) => {
  const filesRoot = await filesRepo.ensureFilesRoot(ownerUserId);
  const storageKey = buildFileStorageKey({
    file: {
      ownerStorageId,
      folderId: filesRoot.id,
      name,
    },
    folderMap: new Map([[filesRoot.id, filesRoot]]),
    filesRoot,
    trashed: false,
  });
  return { filesRoot, storageKey, targetPath: getStoragePath(storageKey) };
};

const createReadyToCommitSession = async ({
  ownerUserId,
  name,
  bytes = Buffer.from("0123456789"),
  conflictStrategy = "safeRename" as const,
}: {
  ownerUserId: string;
  name: string;
  bytes?: Buffer;
  conflictStrategy?: "safeRename" | "replace";
}) => {
  const session = await createResumableSession(
    {
      ownerUserId,
      folderId: null,
      originalName: name,
      mimeType: "application/octet-stream",
      totalSizeBytes: bytes.length,
      expectedChecksum: null,
      conflictStrategy,
      chunkSizeBytes: bytes.length,
    },
    fixedNow,
  );
  await writeAndRecordUploadChunk({
    sessionId: session.id,
    ownerUserId,
    chunkIndex: 0,
    startByte: 0,
    endByte: bytes.length - 1,
    sizeBytes: bytes.length,
    writeBytes: async () => {
      await writeFile(session.tmpPath, bytes);
      return bytes.length;
    },
  });
  await beginSessionCommit({
    id: session.id,
    ownerUserId,
    expectedChecksum: null,
    now: fixedNow,
  });
  return session;
};

const commitInput = ({
  ownerUserId,
  sessionId,
  tmpPath,
  name,
  totalSizeBytes,
  conflictStrategy = "safeRename" as const,
}: {
  ownerUserId: string;
  sessionId: string;
  tmpPath: string;
  name: string;
  totalSizeBytes: number;
  conflictStrategy?: "safeRename" | "replace";
}) => ({
  actorRole: "owner" as const,
  actorUserId: ownerUserId,
  uploadSessionId: sessionId,
  tmpPath,
  folderId: null,
  originalName: name,
  mimeType: "application/octet-stream",
  totalSizeBytes,
  contentChecksum: null,
  conflictStrategy,
});

const runCleanup = (
  options: {
    now?: Date;
    removeStagingPath?: (targetPath: string) => Promise<void>;
    deleteTerminalRows?: (sessionIds: string[]) => Promise<unknown>;
  } = {},
) =>
  cleanupUploadSessionLifecycle({
    storagePaths,
    ...options,
  });

beforeAll(async () => {
  assertTestIsolation();
  await mkdir(tmpRoot, { recursive: true });
  await db
    .insertInto("Instance")
    .values({
      id: "singleton",
      name: "PostgreSQL test",
      storageProtocolVersion: 2,
    })
    .onConflict((conflict) =>
      conflict.column("id").doUpdateSet({ storageProtocolVersion: 2 }),
    )
    .execute();
});

beforeEach(async () => {
  assertTestIsolation();
  vi.clearAllMocks();
  await db.deleteFrom("UploadChunk").execute();
  await db.deleteFrom("UploadSession").execute();
  await db.deleteFrom("StorageMutation").execute();
  await db.deleteFrom("FileVersion").execute();
  await db.deleteFrom("File").execute();
  await db.deleteFrom("Folder").execute();
  await db.deleteFrom("Session").execute();
  await db.deleteFrom("User").execute();
  await db.deleteFrom("SystemSettings").execute();
  await db
    .insertInto("SystemSettings")
    .values({
      id: "singleton",
      maxUploadBytes: 1_000n,
      resumableMaxReservedBytesPerUser: 1_000n,
      resumableMaxReservedBytesInstance: 10_000n,
    })
    .execute();
  await rm(tmpRoot, { recursive: true, force: true });
  await mkdir(tmpRoot, { recursive: true });
});

afterAll(async () => {
  await db.destroy();
});

describe("UPL-01 PostgreSQL admission control", () => {
  it.each(["owner", "member"] as const)(
    "applies saved limits without restarting and keeps admitted uploads finishable for %s",
    async (role) => {
      const owner = await createUser();
      await db
        .updateTable("User")
        .set({ isOwner: true })
        .where("id", "=", owner.id)
        .returning("id")
        .executeTakeFirstOrThrow();
      const uploader = role === "owner" ? owner : await createUser();
      const folder = await filesRepo.ensureFilesRoot(uploader.id);
      const authenticate = (id: string, isOwner: boolean) =>
        vi.mocked(getRequestSession).mockResolvedValue({
          user: { id, role: isOwner ? "owner" : "member", isOwner },
        } as Awaited<ReturnType<typeof getRequestSession>>);
      const headers = { "content-type": "application/json" };
      const save = async (
        maxUploadBytes: string,
        uploadTimeoutMinutes: string,
      ) => {
        authenticate(owner.id, true);
        const current = await db
          .selectFrom("SystemSettings")
          .selectAll()
          .where("id", "=", "singleton")
          .executeTakeFirstOrThrow();
        const response = await app.request("/api/admin/settings", {
          method: "PUT",
          headers,
          body: JSON.stringify({
            ...toSettingsValues(current),
            maxUploadBytes,
            uploadTimeoutMinutes,
            updateCheckEnabled: "",
          }),
        });
        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toMatchObject({ success: true });
      };
      const start = (totalSizeBytes: number, originalName: string) => {
        authenticate(uploader.id, role === "owner");
        return app.request("/api/uploads/sessions", {
          method: "POST",
          headers,
          body: JSON.stringify({
            folderId: folder.id,
            originalName,
            mimeType: "application/octet-stream",
            totalSizeBytes,
          }),
        });
      };

      await save("10", "60");
      expect((await start(8, "first.bin")).status).toBe(201);
      expect(await createUploadDeadline(0)).toBe(60 * 60_000);
      await save("20", "120");
      const larger = await start(15, "larger.bin");
      expect(larger.status).toBe(201);
      const session = (await larger.json()) as { id: string };
      expect(await createUploadDeadline(0)).toBe(120 * 60_000);

      await save("10", "30");
      const refused = await start(15, "refused.bin");
      expect(refused.status).toBe(413);
      await expect(refused.json()).resolves.toEqual({
        code: "UPLOAD_SIZE_LIMIT_EXCEEDED",
        error: "This file exceeds the server's 10 B upload limit.",
        details: { maxUploadBytes: "10" },
      });
      expect((await start(10, "boundary.bin")).status).toBe(201);
      expect(await createUploadDeadline(0)).toBe(30 * 60_000);

      const bytes = Buffer.alloc(15, 42);
      const chunk = await app.request(`/api/uploads/sessions/${session.id}`, {
        method: "PATCH",
        headers: {
          "content-type": "application/octet-stream",
          "content-range": "bytes 0-14/15",
          "content-length": "15",
        },
        body: bytes,
      });
      expect(chunk.status).toBe(200);
      const completed = await app.request(
        `/api/uploads/sessions/${session.id}/complete`,
        {
          method: "POST",
          headers,
          body: JSON.stringify({
            expectedChecksum: createHash("sha256").update(bytes).digest("hex"),
          }),
        },
      );
      expect(completed.status).toBe(201);
      const file = await db
        .selectFrom("File")
        .selectAll()
        .where("ownerUserId", "=", uploader.id)
        .where("originalName", "=", "larger.bin")
        .executeTakeFirstOrThrow();
      expect(await readFile(getStoragePath(file.storageKey))).toEqual(bytes);
      expect(
        await countRows(
          db
            .selectFrom("UploadSession")
            .where("originalName", "=", "refused.bin"),
        ),
      ).toBe(0);
    },
  );

  it("refuses a PostgreSQL target without a generated isolated database", () => {
    expect(() =>
      assertIsolatedPostgresTestTarget({
        databaseUrl: "postgresql://localhost/staaash",
        databaseName: "staaash",
      }),
    ).toThrow("Refusing non-generated PostgreSQL test database.");
    expect(() =>
      assertIsolatedPostgresTestTarget({
        databaseUrl: "postgresql://localhost/staaash",
        databaseName: "staaash_test_00000000000000000000000000000000",
      }),
    ).toThrow("PostgreSQL test URL is not bound to generated database.");
  });

  it("serializes the final per-user and instance session slots", async () => {
    const firstUser = await createUser();
    const secondUser = await createUser();

    await seedSessions({
      ownerUserIds: [firstUser.id],
      count: OPEN_SESSION_LIMITS.perUser - 1,
    });
    await expectOneAdmission([
      reserve({ ownerUserId: firstUser.id, sizeBytes: 10 }),
      reserve({ ownerUserId: firstUser.id, sizeBytes: 10 }),
    ]);
    expect(
      await countRows(
        db.selectFrom("UploadSession").where("ownerUserId", "=", firstUser.id),
      ),
    ).toBe(OPEN_SESSION_LIMITS.perUser);

    await db.deleteFrom("UploadSession").execute();
    const others = await Promise.all(
      Array.from(
        {
          length: Math.ceil(
            OPEN_SESSION_LIMITS.instance / OPEN_SESSION_LIMITS.perUser,
          ),
        },
        () => createUser(),
      ),
    );
    await seedSessions({
      ownerUserIds: others.map((user) => user.id),
      count: OPEN_SESSION_LIMITS.instance - 1,
    });
    await expectOneAdmission([
      reserve({ ownerUserId: firstUser.id, sizeBytes: 10 }),
      reserve({ ownerUserId: secondUser.id, sizeBytes: 10 }),
    ]);
    expect(await countRows(db.selectFrom("UploadSession"))).toBe(
      OPEN_SESSION_LIMITS.instance,
    );
  });

  it("serializes the final per-user and instance staged-byte capacity", async () => {
    const firstUser = await createUser();
    const secondUser = await createUser();

    await setLimits({
      maxUploadBytes: 100n,
      perUserBytes: 100n,
      instanceBytes: 1_000n,
    });
    await expectOneAdmission([
      reserve({ ownerUserId: firstUser.id, sizeBytes: 60 }),
      reserve({ ownerUserId: firstUser.id, sizeBytes: 60 }),
    ]);
    expect(
      await db
        .selectFrom("UploadSession")
        .select("totalSizeBytes")
        .where("ownerUserId", "=", firstUser.id)
        .execute(),
    ).toEqual([{ totalSizeBytes: 60n }]);

    await db.deleteFrom("UploadSession").execute();
    await setLimits({
      maxUploadBytes: 100n,
      perUserBytes: 100n,
      instanceBytes: 100n,
    });
    await expectOneAdmission([
      reserve({ ownerUserId: firstUser.id, sizeBytes: 60 }),
      reserve({ ownerUserId: secondUser.id, sizeBytes: 60 }),
    ]);
    expect(
      await db.selectFrom("UploadSession").select("totalSizeBytes").execute(),
    ).toEqual([{ totalSizeBytes: 60n }]);
  });

  it("admits exact boundaries and rejects the next byte", async () => {
    const user = await createUser();
    await setLimits({
      maxUploadBytes: 100n,
      perUserBytes: 100n,
      instanceBytes: 100n,
    });

    await expect(
      reserve({ ownerUserId: user.id, sizeBytes: 100 }),
    ).resolves.toMatchObject({ totalSizeBytes: 100n });
    await expectAdmissionCode(
      reserve({ ownerUserId: user.id, sizeBytes: 1 }),
      "RESUMABLE_USER_RESERVED_BYTES_LIMIT_EXCEEDED",
    );

    await db.deleteFrom("UploadSession").execute();
    await expectAdmissionCode(
      reserve({ ownerUserId: user.id, sizeBytes: 101 }),
      "UPLOAD_SIZE_LIMIT_EXCEEDED",
    );
  });

  it("counts active reservations in quota and permits users without a quota", async () => {
    const limited = await createUser(100n);
    const unlimited = await createUser(null);
    await reserve({ ownerUserId: limited.id, sizeBytes: 60 });

    await expectAdmissionCode(
      reserve({ ownerUserId: limited.id, sizeBytes: 41 }),
      "USER_STORAGE_QUOTA_EXCEEDED",
    );
    await expect(
      reserve({ ownerUserId: unlimited.id, sizeBytes: 1_000 }),
    ).resolves.toBeDefined();

    const usage = await getUserStorageUsed(limited.id);
    expect(usage).toEqual({
      committedBytes: 0n,
      reservedBytes: 60n,
      usedBytes: 60n,
    });
  });

  it("serializes a resumable reservation against ordinary committed growth", async () => {
    const user = await createUser(100n);
    const fileId = randomUUID();
    const results = await expectOneAdmission([
      reserve({ ownerUserId: user.id, sizeBytes: 60 }),
      withUserQuotaWrite({
        ownerUserId: user.id,
        additionalBytes: 60n,
        callback: (tx) =>
          tx
            .insertInto("File")
            .values({
              id: fileId,
              ownerUserId: user.id,
              folderId: null,
              originalName: "ordinary.bin",
              storageKey: `files/${user.storageId}/ordinary.bin`,
              mimeType: "application/octet-stream",
              sizeBytes: 60n,
            })
            .execute(),
      }),
    ]);
    const rejected = results.find((result) => result.status === "rejected");
    expect(
      rejected?.status === "rejected" &&
        (rejected.reason instanceof UploadAdmissionError ||
          rejected.reason instanceof FilesError),
    ).toBe(true);

    const usage = await getUserStorageUsed(user.id);
    expect(usage.usedBytes).toBe(60n);
  });

  it("keeps a failed filesystem allocation as a terminal DB-owned record", async () => {
    const user = await createUser();
    await expect(
      createResumableSession(
        {
          ownerUserId: user.id,
          folderId: null,
          originalName: "allocation.bin",
          mimeType: "application/octet-stream",
          totalSizeBytes: 10,
          expectedChecksum: null,
          conflictStrategy: "safeRename",
        },
        fixedNow,
        async () => {
          throw Object.assign(new Error("permission denied"), {
            code: "EACCES",
          });
        },
      ),
    ).rejects.toHaveProperty("code", "EACCES");

    const session = await db
      .selectFrom("UploadSession")
      .selectAll()
      .executeTakeFirstOrThrow();
    expect(session).toMatchObject({
      status: "failed",
      stagingReleasedAt: expect.any(Date),
      terminalAt: expect.any(Date),
    });
    await expect(access(session.tmpPath)).rejects.toBeDefined();
  });

  it("answers a retried start with the first session and reserves its space once", async () => {
    const user = await createUser(100n);
    const start = (idempotencyKey: string, totalSizeBytes = 60) =>
      createResumableSession(
        {
          ownerUserId: user.id,
          folderId: null,
          originalName: "retry.bin",
          mimeType: "application/octet-stream",
          totalSizeBytes,
          expectedChecksum: null,
          conflictStrategy: "safeRename",
          idempotencyKey,
        },
        fixedNow,
      );

    // The retry can arrive while the first try is still running.
    const results = await Promise.allSettled([
      start("lost-reply"),
      start("lost-reply"),
    ]);
    for (const result of results) {
      if (result.status === "rejected") {
        expect(result.reason).toMatchObject({ code: "UPLOAD_ADMISSION_BUSY" });
      }
    }
    const first = await start("lost-reply");
    for (const result of results) {
      if (result.status === "fulfilled") expect(result.value.id).toBe(first.id);
    }
    expect(await countRows(db.selectFrom("UploadSession"))).toBe(1);
    await expect(getUserStorageUsed(user.id)).resolves.toMatchObject({
      reservedBytes: 60n,
    });

    await expect(start("lost-reply", 61)).rejects.toMatchObject({
      code: "STORAGE_IDEMPOTENCY_KEY_REUSED",
    });
    await expectAdmissionCode(
      start("another-file"),
      "USER_STORAGE_QUOTA_EXCEEDED",
    );

    await cancelAndCleanupResumableSession({
      id: first.id,
      ownerUserId: user.id,
      tmpPath: first.tmpPath,
    });
    // A Retry after the first upload ended gets a new session.
    const next = await start("lost-reply");
    expect(next.id).not.toBe(first.id);
    await expect(getUserStorageUsed(user.id)).resolves.toMatchObject({
      reservedBytes: 60n,
    });
  });

  it("reads the Idempotency-Key a client sends to start an upload", async () => {
    const user = await createUser();
    const folder = await filesRepo.ensureFilesRoot(user.id);
    vi.mocked(getRequestSession).mockResolvedValue({
      user: { id: user.id, role: "member", isOwner: false },
    } as Awaited<ReturnType<typeof getRequestSession>>);
    const start = () =>
      app.request("/api/uploads/sessions", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "idempotency-key": "route-retry",
        },
        body: JSON.stringify({
          folderId: folder.id,
          originalName: "route.bin",
          mimeType: "application/octet-stream",
          totalSizeBytes: 10,
        }),
      });

    const first = await start();
    const again = await start();
    expect([first.status, again.status]).toEqual([201, 201]);
    const [{ id }, retried] = (await Promise.all([
      first.json(),
      again.json(),
    ])) as Array<{ id: string }>;
    expect(retried!.id).toBe(id);
  });
});

describe("UPL-01 PostgreSQL lifecycle and cleanup", () => {
  it("recovers a crash-equivalent expired provisional reservation", async () => {
    const user = await createUser();
    const session = await reserve({
      ownerUserId: user.id,
      sizeBytes: 10,
      expiresAt: new Date(fixedNow.getTime() - 1),
    });

    await runCleanup({ now: fixedNow });

    expect(
      await db
        .selectFrom("UploadSession")
        .selectAll()
        .where("id", "=", session.id)
        .executeTakeFirstOrThrow(),
    ).toMatchObject({
      status: "expired",
      terminalAt: fixedNow,
      stagingReleasedAt: fixedNow,
    });
  });

  it("leaves a commit alone while its request keeps touching it", async () => {
    vi.useFakeTimers({ toFake: ["setInterval"] });
    const user = await createUser();
    const session = await createReadyToCommitSession({
      ownerUserId: user.id,
      name: "live.bin",
    });
    const quiet = new Date(Date.now() - 60 * 60 * 1000);
    await db
      .updateTable("UploadSession")
      .set({ updatedAt: quiet })
      .where("id", "=", session.id)
      .returning("id")
      .executeTakeFirstOrThrow();
    const stop = keepSessionCommitAlive(session.id, user.id);
    try {
      await vi.advanceTimersByTimeAsync(UPLOAD_COMMIT_HEARTBEAT_MS);
      await expect
        .poll(
          async () =>
            (
              await db
                .selectFrom("UploadSession")
                .selectAll()
                .where("id", "=", session.id)
                .executeTakeFirstOrThrow()
            ).updatedAt.getTime() > quiet.getTime(),
        )
        .toBe(true);
    } finally {
      stop();
      vi.useRealTimers();
    }
    await runCleanup({ now: new Date() });
    expect(
      await db
        .selectFrom("UploadSession")
        .selectAll()
        .where("id", "=", session.id)
        .executeTakeFirstOrThrow(),
    ).toMatchObject({ status: "committing" });
  });

  it("keeps a newer commit and its staging when an older attempt ends", async () => {
    const user = await createUser();
    const session = await createReadyToCommitSession({
      ownerUserId: user.id,
      name: "handed-over.bin",
    });
    const { expiresAt: older } = await db
      .selectFrom("UploadSession")
      .selectAll()
      .where("id", "=", session.id)
      .executeTakeFirstOrThrow();
    // Cleanup put the quiet commit back, and the device began again.
    await db
      .updateTable("UploadSession")
      .set({ status: "receiving" })
      .where("id", "=", session.id)
      .returning("id")
      .executeTakeFirstOrThrow();
    const newer = await beginSessionCommit({
      id: session.id,
      ownerUserId: user.id,
      expectedChecksum: null,
      now: new Date(fixedNow.getTime() + 1000),
    });
    const fail = (attempt: Date) =>
      failAndCleanupResumableSession({
        id: session.id,
        ownerUserId: user.id,
        tmpPath: session.tmpPath,
        attempt,
      });

    await expect(fail(older)).resolves.toBe(false);
    // An older rollback would leave the newer commit open to a cancel.
    await expect(
      restoreResumableSessionAfterCommitRollback({
        id: session.id,
        ownerUserId: user.id,
        error: new Error("rolled back"),
        attempt: older,
      }),
    ).rejects.toThrow("UPLOAD_SESSION_NOT_COMMITTING");
    await expect(
      cancelAndCleanupResumableSession({
        id: session.id,
        ownerUserId: user.id,
        tmpPath: session.tmpPath,
      }),
    ).resolves.toBe(false);
    expect(
      await db
        .selectFrom("UploadSession")
        .selectAll()
        .where("id", "=", session.id)
        .executeTakeFirstOrThrow(),
    ).toMatchObject({ status: "committing", expiresAt: newer });
    await expect(access(session.tmpPath)).resolves.toBeUndefined();

    await expect(fail(newer)).resolves.toBe(true);
    expect(
      await db
        .selectFrom("UploadSession")
        .selectAll()
        .where("id", "=", session.id)
        .executeTakeFirstOrThrow(),
    ).toMatchObject({ status: "failed" });
    await expect(access(session.tmpPath)).rejects.toThrow();
  });

  it("recovers a quiet commit long before its session expires", async () => {
    const user = await createUser();
    const bytes = Buffer.from("recover-me");
    const session = await createReadyToCommitSession({
      ownerUserId: user.id,
      name: "recover.bin",
      bytes,
    });
    await db
      .updateTable("UploadSession")
      .set({
        expiresAt: futureExpiry,
        updatedAt: new Date(fixedNow.getTime() - UPLOAD_COMMIT_STALE_MS),
      })
      .where("id", "=", session.id)
      .returning("id")
      .executeTakeFirstOrThrow();

    const warnings = await runCleanup({ now: fixedNow });

    expect(warnings).toEqual([
      `${session.id}: Recovered stale committing session: original staging file is present.`,
    ]);
    expect(
      await db
        .selectFrom("UploadSession")
        .selectAll()
        .where("id", "=", session.id)
        .executeTakeFirstOrThrow(),
    ).toMatchObject({
      status: "receiving",
      terminalAt: null,
      stagingReleasedAt: null,
      committedFileId: null,
      cleanupLastError:
        "Recovered stale committing session: original staging file is present.",
    });
    expect(await readFile(session.tmpPath)).toEqual(bytes);
    expect(
      await countRows(
        db.selectFrom("UploadChunk").where("sessionId", "=", session.id),
      ),
    ).toBe(1);
  });

  it("retains a stale replacement when the old target is backed up", async () => {
    const user = await createUser();
    await setLimits({
      maxUploadBytes: 10n,
      perUserBytes: 10n,
      instanceBytes: 10n,
    });
    const name = "replace-before-install.bin";
    const oldBytes = Buffer.from("old-target");
    const newBytes = Buffer.from("new-upload");
    const { filesRoot, storageKey, targetPath } = await getCommittedTarget({
      ownerUserId: user.id,
      ownerStorageId: user.storageId,
      name,
    });
    await mkdir(path.dirname(targetPath), { recursive: true });
    await writeFile(targetPath, oldBytes);
    await filesRepo.createFile({
      ownerUserId: user.id,
      folderId: filesRoot.id,
      name,
      storageKey,
      mimeType: "application/octet-stream",
      sizeBytes: oldBytes.length,
      contentChecksum: null,
    });
    const session = await createReadyToCommitSession({
      ownerUserId: user.id,
      name,
      bytes: newBytes,
      conflictStrategy: "replace",
    });
    const backupPath = `${targetPath}.backup-${session.id}`;
    await rename(targetPath, backupPath);
    await db
      .updateTable("UploadSession")
      .set({ expiresAt: new Date(fixedNow.getTime() - 1) })
      .where("id", "=", session.id)
      .returning("id")
      .executeTakeFirstOrThrow();

    const expectedWarning = `${session.id}: Commit outcome ambiguous: replacement storage state requires reconciliation.`;
    expect(await runCleanup({ now: fixedNow })).toEqual([expectedWarning]);
    expect(
      await db
        .selectFrom("UploadSession")
        .selectAll()
        .where("id", "=", session.id)
        .executeTakeFirstOrThrow(),
    ).toMatchObject({
      status: "committing",
      terminalAt: null,
      stagingReleasedAt: null,
      committedFileId: null,
      cleanupAttemptCount: 1,
      cleanupLastError:
        "Commit outcome ambiguous: replacement storage state requires reconciliation.",
    });
    expect(await getUserStorageUsed(user.id)).toMatchObject({
      reservedBytes: 10n,
    });
    expect(await readFile(session.tmpPath)).toEqual(newBytes);
    expect(await readFile(backupPath)).toEqual(oldBytes);
    await expect(access(targetPath)).rejects.toBeDefined();
    await expectAdmissionCode(
      reserve({ ownerUserId: user.id, sizeBytes: 1 }),
      "RESUMABLE_USER_RESERVED_BYTES_LIMIT_EXCEEDED",
    );

    const afterRetention = new Date(
      fixedNow.getTime() + UPLOAD_TERMINAL_RETENTION_MS * 2,
    );
    expect(await runCleanup({ now: afterRetention })).toEqual([
      expectedWarning,
    ]);
    expect(
      await db
        .selectFrom("UploadSession")
        .selectAll()
        .where("id", "=", session.id)
        .executeTakeFirstOrThrow(),
    ).toMatchObject({
      status: "committing",
      terminalAt: null,
      stagingReleasedAt: null,
      cleanupAttemptCount: 2,
    });
    expect(await readFile(session.tmpPath)).toEqual(newBytes);
    expect(await readFile(backupPath)).toEqual(oldBytes);
    await expect(access(targetPath)).rejects.toBeDefined();
  });

  it("retains a stale replacement midway through rollback", async () => {
    const user = await createUser();
    const name = "replace-mid-rollback.bin";
    const oldBytes = Buffer.from("old-target");
    const newBytes = Buffer.from("new-upload");
    const { filesRoot, storageKey, targetPath } = await getCommittedTarget({
      ownerUserId: user.id,
      ownerStorageId: user.storageId,
      name,
    });
    await mkdir(path.dirname(targetPath), { recursive: true });
    await writeFile(targetPath, oldBytes);
    await filesRepo.createFile({
      ownerUserId: user.id,
      folderId: filesRoot.id,
      name,
      storageKey,
      mimeType: "application/octet-stream",
      sizeBytes: oldBytes.length,
      contentChecksum: null,
    });
    const session = await createReadyToCommitSession({
      ownerUserId: user.id,
      name,
      bytes: newBytes,
      conflictStrategy: "replace",
    });
    const backupPath = `${targetPath}.backup-${session.id}`;
    await rename(targetPath, backupPath);
    await rename(session.tmpPath, targetPath);
    await rename(targetPath, session.tmpPath);
    await db
      .updateTable("UploadSession")
      .set({ expiresAt: new Date(fixedNow.getTime() - 1) })
      .where("id", "=", session.id)
      .returning("id")
      .executeTakeFirstOrThrow();

    const expectedWarning = `${session.id}: Commit outcome ambiguous: replacement storage state requires reconciliation.`;
    expect(await runCleanup({ now: fixedNow })).toEqual([expectedWarning]);
    expect(
      await db
        .selectFrom("UploadSession")
        .selectAll()
        .where("id", "=", session.id)
        .executeTakeFirstOrThrow(),
    ).toMatchObject({
      status: "committing",
      terminalAt: null,
      stagingReleasedAt: null,
      committedFileId: null,
      cleanupLastError:
        "Commit outcome ambiguous: replacement storage state requires reconciliation.",
    });
    expect(await getUserStorageUsed(user.id)).toMatchObject({
      reservedBytes: BigInt(newBytes.length),
    });
    expect(await readFile(session.tmpPath)).toEqual(newBytes);
    expect(await readFile(backupPath)).toEqual(oldBytes);
    await expect(access(targetPath)).rejects.toBeDefined();

    expect(
      await runCleanup({
        now: new Date(fixedNow.getTime() + UPLOAD_TERMINAL_RETENTION_MS * 2),
      }),
    ).toEqual([expectedWarning]);
    expect(
      await db
        .selectFrom("UploadSession")
        .selectAll()
        .where("id", "=", session.id)
        .executeTakeFirstOrThrow(),
    ).toMatchObject({
      status: "committing",
      terminalAt: null,
      stagingReleasedAt: null,
    });
    expect(await readFile(session.tmpPath)).toEqual(newBytes);
    expect(await readFile(backupPath)).toEqual(oldBytes);
    await expect(access(targetPath)).rejects.toBeDefined();
  });

  it("retains ambiguous stale commits and their full capacity liability", async () => {
    const user = await createUser(10n);
    await setLimits({
      maxUploadBytes: 10n,
      perUserBytes: 10n,
      instanceBytes: 10n,
    });
    const session = await createReadyToCommitSession({
      ownerUserId: user.id,
      name: "ambiguous.bin",
    });
    const unknownTarget = path.join(storageRoot, "unknown", "ambiguous.bin");
    await mkdir(path.dirname(unknownTarget), { recursive: true });
    await rename(session.tmpPath, unknownTarget);
    await db
      .updateTable("UploadSession")
      .set({ expiresAt: new Date(fixedNow.getTime() - 1) })
      .where("id", "=", session.id)
      .returning("id")
      .executeTakeFirstOrThrow();

    const warnings = await runCleanup({ now: fixedNow });
    expect(warnings).toEqual([
      `${session.id}: Commit outcome ambiguous: original staging path is missing.`,
    ]);
    const retained = await db
      .selectFrom("UploadSession")
      .selectAll()
      .where("id", "=", session.id)
      .executeTakeFirstOrThrow();
    expect(retained).toMatchObject({
      status: "committing",
      terminalAt: null,
      stagingReleasedAt: null,
      committedFileId: null,
      cleanupAttemptCount: 1,
      cleanupLastError:
        "Commit outcome ambiguous: original staging path is missing.",
    });
    expect(await getUserStorageUsed(user.id)).toMatchObject({
      reservedBytes: 10n,
      usedBytes: 10n,
    });
    await expectAdmissionCode(
      reserve({ ownerUserId: user.id, sizeBytes: 1 }),
      "RESUMABLE_USER_RESERVED_BYTES_LIMIT_EXCEEDED",
    );

    await runCleanup({
      now: new Date(fixedNow.getTime() + UPLOAD_TERMINAL_RETENTION_MS * 2),
    });
    expect(
      await db
        .selectFrom("UploadSession")
        .selectAll()
        .where("id", "=", session.id)
        .executeTakeFirst(),
    ).toBeDefined();
    await expect(access(unknownTarget)).resolves.toBeUndefined();
  });

  it("rolls a transient new-file metadata failure back to staging and retries", async () => {
    const user = await createUser();
    const bytes = Buffer.from("new-upload");
    const name = "retry.bin";
    const session = await createReadyToCommitSession({
      ownerUserId: user.id,
      name,
      bytes,
    });
    const { targetPath } = await getCommittedTarget({
      ownerUserId: user.id,
      ownerStorageId: user.storageId,
      name,
    });
    let failMetadata = true;
    const flakyRepo: FilesRepository = {
      ...filesRepo,
      createFile: async (...args) => {
        if (failMetadata) {
          failMetadata = false;
          throw new Error("transient metadata failure");
        }
        return filesRepo.createFile(...args);
      },
    };
    const service = createFilesService({ repo: flakyRepo });
    const input = commitInput({
      ownerUserId: user.id,
      sessionId: session.id,
      tmpPath: session.tmpPath,
      name,
      totalSizeBytes: bytes.length,
    });

    await expect(service.commitResumableUpload(input)).rejects.toMatchObject({
      name: "ResumableCompletionError",
      code: "RESUMABLE_COMMIT_RETRYABLE",
    });
    expect(await readFile(session.tmpPath)).toEqual(bytes);
    await expect(access(targetPath)).rejects.toBeDefined();
    expect(
      await db
        .selectFrom("UploadSession")
        .selectAll()
        .where("id", "=", session.id)
        .executeTakeFirstOrThrow(),
    ).toMatchObject({
      status: "receiving",
      stagingReleasedAt: null,
      committedFileId: null,
    });
    expect(
      await countRows(
        db.selectFrom("UploadChunk").where("sessionId", "=", session.id),
      ),
    ).toBe(1);

    await beginSessionCommit({
      id: session.id,
      ownerUserId: user.id,
      expectedChecksum: null,
    });
    await expect(service.commitResumableUpload(input)).resolves.toMatchObject({
      name,
      sizeBytes: bytes.length,
    });
    expect(await readFile(targetPath)).toEqual(bytes);
    await expect(access(session.tmpPath)).rejects.toBeDefined();
    expect(
      await db
        .selectFrom("UploadSession")
        .selectAll()
        .where("id", "=", session.id)
        .executeTakeFirstOrThrow(),
    ).toMatchObject({
      status: "completed",
      stagingReleasedAt: expect.any(Date),
      committedFileId: expect.any(String),
    });
    expect(
      await countRows(
        db.selectFrom("UploadChunk").where("sessionId", "=", session.id),
      ),
    ).toBe(0);
  });

  it("keeps an ambiguous failed rollback committing and capacity reserved", async () => {
    const user = await createUser(10n);
    await setLimits({
      maxUploadBytes: 10n,
      perUserBytes: 10n,
      instanceBytes: 10n,
    });
    const bytes = Buffer.from("0123456789");
    const name = "unknown.bin";
    const session = await createReadyToCommitSession({
      ownerUserId: user.id,
      name,
      bytes,
    });
    const { targetPath } = await getCommittedTarget({
      ownerUserId: user.id,
      ownerStorageId: user.storageId,
      name,
    });
    const ambiguousCommit: typeof commitResumableStorageUpload = async ({
      stagedPath,
      targetPath: requestedTarget,
    }) => {
      await mkdir(path.dirname(requestedTarget), { recursive: true });
      await rename(stagedPath, requestedTarget);
      throw new ResumableStorageCommitError({
        outcome: "ambiguous",
        originalError: new Error("metadata unavailable"),
        rollbackError: new Error("rollback unavailable"),
      });
    };
    const service = createFilesService({
      repo: filesRepo,
      commitResumableStorageUpload: ambiguousCommit,
    });

    await expect(
      service.commitResumableUpload(
        commitInput({
          ownerUserId: user.id,
          sessionId: session.id,
          tmpPath: session.tmpPath,
          name,
          totalSizeBytes: bytes.length,
        }),
      ),
    ).rejects.toMatchObject({
      name: "ResumableCompletionError",
      code: "RESUMABLE_COMMIT_AMBIGUOUS",
    } satisfies Partial<ResumableCompletionError>);
    await expect(access(session.tmpPath)).rejects.toBeDefined();
    expect(await readFile(targetPath)).toEqual(bytes);
    expect(
      await db
        .selectFrom("UploadSession")
        .selectAll()
        .where("id", "=", session.id)
        .executeTakeFirstOrThrow(),
    ).toMatchObject({
      status: "committing",
      stagingReleasedAt: null,
      committedFileId: null,
      cleanupLastError: expect.stringContaining("Commit ambiguous"),
    });
    expect(await getUserStorageUsed(user.id)).toMatchObject({
      reservedBytes: 10n,
    });
  });

  it("rolls resumable replacement back to staging and restores old content", async () => {
    const user = await createUser();
    const name = "replace.bin";
    const oldBytes = Buffer.from("old-content");
    const newBytes = Buffer.from("new-content");
    const { filesRoot, storageKey, targetPath } = await getCommittedTarget({
      ownerUserId: user.id,
      ownerStorageId: user.storageId,
      name,
    });
    await mkdir(path.dirname(targetPath), { recursive: true });
    await writeFile(targetPath, oldBytes);
    const existing = await filesRepo.createFile({
      ownerUserId: user.id,
      folderId: filesRoot.id,
      name,
      storageKey,
      mimeType: "application/octet-stream",
      sizeBytes: oldBytes.length,
      contentChecksum: null,
    });
    const session = await createReadyToCommitSession({
      ownerUserId: user.id,
      name,
      bytes: newBytes,
      conflictStrategy: "replace",
    });
    let failMetadata = true;
    const flakyRepo: FilesRepository = {
      ...filesRepo,
      updateFile: async (...args) => {
        if (failMetadata) {
          failMetadata = false;
          throw new Error("transient replacement metadata failure");
        }
        return filesRepo.updateFile(...args);
      },
    };
    const service = createFilesService({ repo: flakyRepo });

    await expect(
      service.commitResumableUpload(
        commitInput({
          ownerUserId: user.id,
          sessionId: session.id,
          tmpPath: session.tmpPath,
          name,
          totalSizeBytes: newBytes.length,
          conflictStrategy: "replace",
        }),
      ),
    ).rejects.toMatchObject({
      name: "ResumableCompletionError",
      code: "RESUMABLE_COMMIT_RETRYABLE",
    });
    expect(await readFile(session.tmpPath)).toEqual(newBytes);
    expect(await readFile(targetPath)).toEqual(oldBytes);
    expect(
      await db
        .selectFrom("File")
        .selectAll()
        .where("id", "=", existing.id)
        .executeTakeFirstOrThrow(),
    ).toMatchObject({ sizeBytes: BigInt(oldBytes.length) });
    expect(
      await db
        .selectFrom("UploadSession")
        .selectAll()
        .where("id", "=", session.id)
        .executeTakeFirstOrThrow(),
    ).toMatchObject({
      status: "receiving",
      stagingReleasedAt: null,
      committedFileId: null,
    });
    expect(
      await countRows(
        db.selectFrom("UploadChunk").where("sessionId", "=", session.id),
      ),
    ).toBe(1);
  });

  it("atomically transfers a committing reservation to committed usage", async () => {
    const user = await createUser(100n);
    const session = await createResumableSession(
      {
        ownerUserId: user.id,
        folderId: null,
        originalName: "complete.bin",
        mimeType: "application/octet-stream",
        totalSizeBytes: 10,
        expectedChecksum: null,
        conflictStrategy: "safeRename",
      },
      fixedNow,
    );
    await writeFile(session.tmpPath, Buffer.alloc(10, 1));
    await db
      .updateTable("UploadSession")
      .set({ receivedBytes: 10n, status: "receiving" })
      .where("id", "=", session.id)
      .returning("id")
      .executeTakeFirstOrThrow();
    await beginSessionCommit({
      id: session.id,
      ownerUserId: user.id,
      expectedChecksum: null,
      now: fixedNow,
    });

    const fileId = randomUUID();
    const targetPath = path.join(storageRoot, "files", `${fileId}.bin`);
    await mkdir(path.dirname(targetPath), { recursive: true });
    await rename(session.tmpPath, targetPath);
    await completeResumableSessionWithFile({
      id: session.id,
      ownerUserId: user.id,
      committedFileId: fileId,
      now: fixedNow,
      callback: (tx) =>
        tx
          .insertInto("File")
          .values({
            id: fileId,
            ownerUserId: user.id,
            folderId: null,
            originalName: "complete.bin",
            storageKey: `files/${fileId}.bin`,
            mimeType: "application/octet-stream",
            sizeBytes: 10n,
          })
          .execute(),
    });

    expect(
      await db
        .selectFrom("UploadSession")
        .selectAll()
        .where("id", "=", session.id)
        .executeTakeFirstOrThrow(),
    ).toMatchObject({
      status: "completed",
      committedFileId: fileId,
      terminalAt: fixedNow,
      stagingReleasedAt: fixedNow,
    });
    expect(await getUserStorageUsed(user.id)).toEqual({
      committedBytes: 10n,
      reservedBytes: 0n,
      usedBytes: 10n,
    });
  });

  it("cancels DB-first, removes chunks, and releases staging after absence", async () => {
    const user = await createUser();
    const session = await createResumableSession(
      {
        ownerUserId: user.id,
        folderId: null,
        originalName: "cancel.bin",
        mimeType: "application/octet-stream",
        totalSizeBytes: 10,
        expectedChecksum: null,
        conflictStrategy: "safeRename",
      },
      fixedNow,
    );
    await writeAndRecordUploadChunk({
      sessionId: session.id,
      ownerUserId: user.id,
      chunkIndex: 0,
      startByte: 0,
      endByte: 4,
      sizeBytes: 5,
      writeBytes: async () => {
        await writeFile(session.tmpPath, Buffer.alloc(5, 1));
        return 5;
      },
    });

    await cancelAndCleanupResumableSession({
      id: session.id,
      ownerUserId: user.id,
      tmpPath: session.tmpPath,
    });

    expect(
      await db
        .selectFrom("UploadSession")
        .selectAll()
        .where("id", "=", session.id)
        .executeTakeFirstOrThrow(),
    ).toMatchObject({
      status: "cancelled",
      terminalAt: expect.any(Date),
      stagingReleasedAt: expect.any(Date),
    });
    expect(
      await countRows(
        db.selectFrom("UploadChunk").where("sessionId", "=", session.id),
      ),
    ).toBe(0);
    await expect(access(session.tmpPath)).rejects.toBeDefined();
  });

  it("leaves a committing session and its staged bytes to the commit", async () => {
    const user = await createUser();
    const session = await createReadyToCommitSession({
      ownerUserId: user.id,
      name: "late-cancel.bin",
    });

    await expect(
      cancelAndCleanupResumableSession({
        id: session.id,
        ownerUserId: user.id,
        tmpPath: session.tmpPath,
      }),
    ).resolves.toBe(false);

    expect(
      await db
        .selectFrom("UploadSession")
        .selectAll()
        .where("id", "=", session.id)
        .executeTakeFirstOrThrow(),
    ).toMatchObject({ status: "committing", stagingReleasedAt: null });
    expect(await readFile(session.tmpPath)).toEqual(Buffer.from("0123456789"));
  });

  it("serializes duplicate chunk writes and records the bytes once", async () => {
    const user = await createUser();
    const session = await createResumableSession(
      {
        ownerUserId: user.id,
        folderId: null,
        originalName: "duplicate.bin",
        mimeType: "application/octet-stream",
        totalSizeBytes: 5,
        expectedChecksum: null,
        conflictStrategy: "safeRename",
        chunkSizeBytes: 5,
      },
      fixedNow,
    );
    const writerStarted = deferred();
    const releaseWriter = deferred();
    const first = writeAndRecordUploadChunk({
      sessionId: session.id,
      ownerUserId: user.id,
      chunkIndex: 0,
      startByte: 0,
      endByte: 4,
      sizeBytes: 5,
      writeBytes: async () => {
        writerStarted.resolve();
        await releaseWriter.promise;
        await writeFile(session.tmpPath, Buffer.alloc(5, 1));
        return 5;
      },
    });
    await writerStarted.promise;
    const duplicateWriter = vi.fn(async () => 5);
    const duplicate = writeAndRecordUploadChunk({
      sessionId: session.id,
      ownerUserId: user.id,
      chunkIndex: 0,
      startByte: 0,
      endByte: 4,
      sizeBytes: 5,
      writeBytes: duplicateWriter,
    });

    try {
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(duplicateWriter).not.toHaveBeenCalled();
    } finally {
      releaseWriter.resolve();
    }

    await expect(Promise.all([first, duplicate])).resolves.toEqual([5, 5]);
    expect(duplicateWriter).not.toHaveBeenCalled();
    expect(
      await countRows(
        db.selectFrom("UploadChunk").where("sessionId", "=", session.id),
      ),
    ).toBe(1);
    expect(
      await db
        .selectFrom("UploadSession")
        .selectAll()
        .where("id", "=", session.id)
        .executeTakeFirstOrThrow(),
    ).toMatchObject({ receivedBytes: 5n });
  });

  it("keeps cancellation from deleting staging during a chunk write", async () => {
    const user = await createUser();
    const session = await createResumableSession(
      {
        ownerUserId: user.id,
        folderId: null,
        originalName: "cancel-during-write.bin",
        mimeType: "application/octet-stream",
        totalSizeBytes: 5,
        expectedChecksum: null,
        conflictStrategy: "safeRename",
        chunkSizeBytes: 5,
      },
      fixedNow,
    );
    const writerStarted = deferred();
    const releaseWriter = deferred();
    const upload = writeAndRecordUploadChunk({
      sessionId: session.id,
      ownerUserId: user.id,
      chunkIndex: 0,
      startByte: 0,
      endByte: 4,
      sizeBytes: 5,
      writeBytes: async () => {
        writerStarted.resolve();
        await releaseWriter.promise;
        await writeFile(session.tmpPath, Buffer.alloc(5, 1));
        return 5;
      },
    });
    await writerStarted.promise;

    let cancellation: ReturnType<typeof cancelAndCleanupResumableSession>;
    try {
      const probe = await getPostgresPool().connect();
      try {
        const lock = await probe.query<{ acquired: boolean }>(
          "SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS acquired",
          [`upload-session:${session.id}`],
        );
        expect(lock.rows[0]?.acquired).toBe(false);
      } finally {
        probe.release();
      }

      cancellation = cancelAndCleanupResumableSession({
        id: session.id,
        ownerUserId: user.id,
        tmpPath: session.tmpPath,
      });
      await new Promise<void>((resolve) => setImmediate(resolve));
      await expect(access(session.tmpPath)).resolves.toBeUndefined();
    } finally {
      releaseWriter.resolve();
      await Promise.allSettled([upload, cancellation!]);
    }

    await upload;
    await cancellation;
    expect(
      await db
        .selectFrom("UploadSession")
        .selectAll()
        .where("id", "=", session.id)
        .executeTakeFirstOrThrow(),
    ).toMatchObject({ status: "cancelled" });
    expect(
      await countRows(
        db.selectFrom("UploadChunk").where("sessionId", "=", session.id),
      ),
    ).toBe(0);
    await expect(access(session.tmpPath)).rejects.toBeDefined();
  });

  it("cleans terminal chunks/files, retains parents, then deletes after retention", async () => {
    const user = await createUser();
    const sessions = await Promise.all(
      (["completed", "failed", "cancelled", "expired"] as const).map((status) =>
        createTerminalSession({
          ownerUserId: user.id,
          status,
          withChunk: true,
          withFile: true,
        }),
      ),
    );

    await runCleanup({ now: fixedNow });
    expect(await countRows(db.selectFrom("UploadSession"))).toBe(4);
    expect(await countRows(db.selectFrom("UploadChunk"))).toBe(0);
    for (const session of sessions) {
      await expect(access(session.tmpPath)).rejects.toBeDefined();
    }
    expect(
      await countRows(
        db
          .selectFrom("UploadSession")
          .where("stagingReleasedAt", "=", fixedNow),
      ),
    ).toBe(4);

    await runCleanup({
      now: new Date(fixedNow.getTime() + UPLOAD_TERMINAL_RETENTION_MS + 1),
    });
    expect(await countRows(db.selectFrom("UploadSession"))).toBe(0);
  });

  it("preserves a valid active session and it accepts the next chunk", async () => {
    const user = await createUser();
    const session = await createResumableSession(
      {
        ownerUserId: user.id,
        folderId: null,
        originalName: "active.bin",
        mimeType: "application/octet-stream",
        totalSizeBytes: 10,
        expectedChecksum: null,
        conflictStrategy: "safeRename",
        chunkSizeBytes: 5,
      },
      fixedNow,
    );
    await writeAndRecordUploadChunk({
      sessionId: session.id,
      ownerUserId: user.id,
      chunkIndex: 0,
      startByte: 0,
      endByte: 4,
      sizeBytes: 5,
      writeBytes: async () => {
        await writeFile(session.tmpPath, Buffer.alloc(5, 1));
        return 5;
      },
    });
    const staleTime = new Date(
      fixedNow.getTime() - storagePaths.uploadStagingTtlMs - 1,
    );
    await utimes(session.tmpPath, staleTime, staleTime);

    await runCleanup({ now: fixedNow });
    await expect(access(session.tmpPath)).resolves.toBeUndefined();

    vi.mocked(getRequestSession).mockResolvedValue({
      user: { id: user.id, role: "owner" },
    } as Awaited<ReturnType<typeof getRequestSession>>);
    const request = new Request(
      `http://localhost:3000/api/uploads/sessions/${session.id}`,
      {
        method: "PATCH",
        headers: {
          "content-length": "5",
          "content-range": "bytes 5-9/10",
          "content-type": "application/octet-stream",
          host: "localhost:3000",
          origin: "http://localhost:3000",
        },
        body: Buffer.alloc(5, 2),
      },
    );
    const response = await app.request(request);

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      receivedBytes: 10,
      chunkIndex: 1,
    });
    expect(await readFile(session.tmpPath)).toEqual(
      Buffer.concat([Buffer.alloc(5, 1), Buffer.alloc(5, 2)]),
    );
    expect(
      await countRows(
        db.selectFrom("UploadChunk").where("sessionId", "=", session.id),
      ),
    ).toBe(2);
  });

  it("retains failed staging liability, retries it, and stops at the byte boundary", async () => {
    const user = await createUser();
    const unrelatedUser = await createUser();
    await setLimits({
      maxUploadBytes: 100n,
      perUserBytes: 100n,
      instanceBytes: 1_000n,
    });
    const failed = await createTerminalSession({
      ownerUserId: user.id,
      sizeBytes: 60,
      terminalAt: new Date(
        fixedNow.getTime() - UPLOAD_TERMINAL_RETENTION_MS - 1,
      ),
      withFile: true,
    });

    const warnings = await runCleanup({
      now: fixedNow,
      removeStagingPath: async () => {
        throw new Error("simulated permission failure");
      },
    });
    expect(warnings).toHaveLength(1);
    expect(
      await db
        .selectFrom("UploadSession")
        .selectAll()
        .where("id", "=", failed.id)
        .executeTakeFirstOrThrow(),
    ).toMatchObject({
      stagingReleasedAt: null,
      cleanupAttemptCount: 1,
      cleanupLastError: "simulated permission failure",
    });
    await expect(
      reserve({ ownerUserId: unrelatedUser.id, sizeBytes: 10 }),
    ).resolves.toBeDefined();

    await runCleanup({
      now: fixedNow,
      removeStagingPath: async () => {
        throw new Error("simulated permission failure");
      },
    });
    expect(
      await db
        .selectFrom("UploadSession")
        .selectAll()
        .where("id", "=", failed.id)
        .executeTakeFirstOrThrow(),
    ).toMatchObject({
      stagingReleasedAt: null,
      cleanupAttemptCount: 2,
      cleanupLastError: "simulated permission failure",
    });

    await expect(
      reserve({ ownerUserId: user.id, sizeBytes: 40 }),
    ).resolves.toBeDefined();
    await expectAdmissionCode(
      reserve({ ownerUserId: user.id, sizeBytes: 1 }),
      "RESUMABLE_USER_RESERVED_BYTES_LIMIT_EXCEEDED",
    );

    await db
      .deleteFrom("UploadSession")
      .where("status", "=", "allocating")
      .execute();
    await runCleanup({ now: fixedNow });
    expect(
      await db
        .selectFrom("UploadSession")
        .selectAll()
        .where("id", "=", failed.id)
        .executeTakeFirst(),
    ).toBeUndefined();
    await expect(access(failed.tmpPath)).rejects.toBeDefined();
  });

  it("does not count finished sessions still within their retention", async () => {
    const user = await createUser();
    await seedSessions({
      ownerUserIds: [user.id],
      count: TERMINAL_BACKLOG_LIMITS.perUser + 4,
      status: "completed",
      terminalAt: new Date(),
    });
    await expect(
      reserve({ ownerUserId: user.id, sizeBytes: 1 }),
    ).resolves.toBeDefined();
  });

  it("does not block on one released overdue parent or transient DB deletion failure", async () => {
    const user = await createUser();
    const overdue = await createTerminalSession({
      ownerUserId: user.id,
      terminalAt: new Date(
        fixedNow.getTime() - UPLOAD_TERMINAL_RETENTION_MS - 1,
      ),
      stagingReleasedAt: fixedNow,
    });

    const warnings = await runCleanup({
      now: fixedNow,
      deleteTerminalRows: async () => {
        throw new Error("simulated database deletion failure");
      },
    });
    expect(warnings).toEqual([
      "terminal rows: simulated database deletion failure",
    ]);
    expect(
      await db
        .selectFrom("UploadSession")
        .selectAll()
        .where("id", "=", overdue.id)
        .executeTakeFirst(),
    ).toBeDefined();
    await expect(
      reserve({ ownerUserId: user.id, sizeBytes: 10 }),
    ).resolves.toBeDefined();

    await db
      .deleteFrom("UploadSession")
      .where("status", "=", "allocating")
      .execute();
    await runCleanup({ now: fixedNow });
    expect(
      await db
        .selectFrom("UploadSession")
        .selectAll()
        .where("id", "=", overdue.id)
        .executeTakeFirst(),
    ).toBeUndefined();
  });

  it("backpressures only at a systemic bounded backlog and resumes after recovery", async () => {
    const firstUser = await createUser();
    const secondUser = await createUser();
    // Admission compares with the database clock, not the fixed test time.
    const oldTerminalAt = new Date(
      Date.now() - UPLOAD_TERMINAL_RETENTION_MS - 1000,
    );
    // Spread over enough people that no one reaches their own backlog limit.
    const others = await Promise.all(
      Array.from(
        {
          length:
            TERMINAL_BACKLOG_LIMITS.instance / TERMINAL_BACKLOG_LIMITS.perUser,
        },
        () => createUser(),
      ),
    );
    await seedSessions({
      ownerUserIds: [firstUser, secondUser, ...others].map((user) => user.id),
      count: TERMINAL_BACKLOG_LIMITS.instance,
      status: "failed",
      terminalAt: oldTerminalAt,
      withChunk: true,
    });

    await expectAdmissionCode(
      reserve({ ownerUserId: firstUser.id, sizeBytes: 1 }),
      "UPLOAD_INSTANCE_SESSION_BACKLOG_LIMIT_EXCEEDED",
    );
    expect(await countRows(db.selectFrom("UploadChunk"))).toBe(
      TERMINAL_BACKLOG_LIMITS.instance,
    );

    // Each cleanup run takes one batch.
    while ((await countRows(db.selectFrom("UploadSession"))) > 0) {
      await runCleanup({ now: fixedNow });
    }
    expect(await countRows(db.selectFrom("UploadChunk"))).toBe(0);
    await expect(
      reserve({ ownerUserId: firstUser.id, sizeBytes: 1 }),
    ).resolves.toBeDefined();
  }, 120_000);

  it("grandfathers an admitted completion after limits and quota are reduced", async () => {
    const user = await createUser(100n);
    await setLimits({
      maxUploadBytes: 100n,
      perUserBytes: 100n,
      instanceBytes: 1_000n,
    });
    const session = await reserve({ ownerUserId: user.id, sizeBytes: 80 });
    await db
      .updateTable("UploadSession")
      .set({ status: "created" })
      .where("id", "=", session.id)
      .returning("id")
      .executeTakeFirstOrThrow();
    await setLimits({
      maxUploadBytes: 50n,
      perUserBytes: 50n,
      instanceBytes: 1_000n,
    });
    await db
      .updateTable("User")
      .set({ storageLimitBytes: 50n })
      .where("id", "=", user.id)
      .returning("id")
      .executeTakeFirstOrThrow();

    await beginSessionCommit({
      id: session.id,
      ownerUserId: user.id,
      expectedChecksum: null,
      now: fixedNow,
    });
    const fileId = randomUUID();
    await completeResumableSessionWithFile({
      id: session.id,
      ownerUserId: user.id,
      committedFileId: fileId,
      now: fixedNow,
      callback: (tx) =>
        tx
          .insertInto("File")
          .values({
            id: fileId,
            ownerUserId: user.id,
            folderId: null,
            originalName: "grandfathered.bin",
            storageKey: `files/${fileId}.bin`,
            mimeType: "application/octet-stream",
            sizeBytes: 80n,
          })
          .execute(),
    });
    expect(await getUserStorageUsed(user.id)).toMatchObject({
      committedBytes: 80n,
      reservedBytes: 0n,
    });
    await expectAdmissionCode(
      reserve({ ownerUserId: user.id, sizeBytes: 1 }),
      "USER_STORAGE_QUOTA_EXCEEDED",
    );
  });
});
