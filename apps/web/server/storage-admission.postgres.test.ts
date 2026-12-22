import { randomUUID, createHash } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { Client } from "pg";
import { beforeAll, describe, expect, inject, it } from "vite-plus/test";
import {
  getDb,
  getPostgresPool,
  getStorageDb,
  sql,
  toJson,
} from "@staaash/db/client";
import {
  prepareStorageMutation,
  claimStorageMutation,
  commitStorageMutationMetadata,
  StorageMutationConflictError,
} from "@staaash/db/storage-mutations";
import { getQueueBacklogSummary } from "@staaash/db/health";
import {
  runStorageTransaction,
  waitForStorageAdmission,
  StorageAdmissionBusyError,
  StorageAdmissionCancelledError,
  StorageTransactionUnavailableError,
} from "@staaash/db/storage-transactions";
import { filesService } from "./files/service";
import { buildInstanceHealthSummary } from "./health";
import { countRows } from "./count-rows.test-helper";

const db = getDb();
const createOwner = async (limit: bigint | null = null) => {
  const owner = await db
    .insertInto("User")
    .values({
      id: randomUUID(),
      email: `${randomUUID()}@admission.test`,
      storageId: randomUUID(),
      passwordHash: "test-only",
      storageLimitBytes: limit,
    })
    .returningAll()
    .executeTakeFirstOrThrow();
  const folder = await db
    .insertInto("Folder")
    .values({ ownerUserId: owner.id, name: "Files", isFilesRoot: true })
    .returningAll()
    .executeTakeFirstOrThrow();
  return { owner, folder };
};
const input = (ownerUserId: string, id = randomUUID()) => ({
  id,
  kind: "upload_create" as const,
  ownerUserId,
  idempotencyKey: id,
  requestHash: "probe",
  reservedBytes: 1n,
  intentJson: { version: 1, metadataOperations: [] },
  steps: [
    {
      action: "rename" as const,
      sourceKey: `tmp/${id}`,
      targetKey: `files/${id}`,
      expectedNodeType: "file" as const,
    },
  ],
  entities: [
    {
      entityType: "file" as const,
      entityId: randomUUID(),
      preRevision: -1,
      postRevision: 0,
    },
  ],
});
const rowCounts = async (id: string) =>
  sql<{ count: bigint }>`
    SELECT count(*) FROM "StorageMutation" WHERE id = ${id}
    UNION ALL SELECT count(*) FROM "StorageMutationStep" WHERE "mutationId" = ${id}
    UNION ALL SELECT count(*) FROM "StorageMutationEntity" WHERE "mutationId" = ${id}
    UNION ALL SELECT count(*) FROM "StorageMutationResource" WHERE "mutationId" = ${id}`
    .execute(db)
    .then(({ rows }) => rows.map((row) => Number(row.count)));
const lockOwner = async (id: string) => {
  const lock = new Client({ connectionString: inject("postgresDatabaseUrl") });
  await lock.connect();
  await lock.query("BEGIN");
  await lock.query('SELECT id FROM "User" WHERE id=$1 FOR UPDATE', [id]);
  return async () => {
    await lock.query("ROLLBACK");
    await lock.end();
  };
};
const upload = (
  { owner, folder }: Awaited<ReturnType<typeof createOwner>>,
  key = randomUUID(),
  signal?: AbortSignal,
) =>
  filesService.uploadFiles({
    actorRole: "member",
    actorUserId: owner.id,
    folderId: folder.id,
    idempotencyKey: key,
    signal,
    items: [
      {
        clientKey: key,
        originalName: `${key}.txt`,
        conflictStrategy: "fail",
        file: new File(["original bytes"], `${key}.txt`, {
          type: "text/plain",
        }),
      },
    ],
  });

beforeAll(async () => {
  await db
    .insertInto("Instance")
    .values({
      id: "singleton",
      name: "Admission regression",
      storageProtocolVersion: 2,
    })
    .onConflict((conflict) =>
      conflict.column("id").doUpdateSet({ storageProtocolVersion: 2 }),
    )
    .execute();
  await db
    .insertInto("SystemSettings")
    .values({ id: "singleton" })
    .onConflict((conflict) => conflict.column("id").doNothing())
    .execute();
});

describe("readiness and operational history", () => {
  it.each([
    "media.derivative.generate",
    "staging.cleanup",
    "unknown.future.job",
  ])("keeps %s failure visible without removing traffic", async (kind) => {
    const job = await db
      .insertInto("BackgroundJob")
      .values({
        kind,
        status: "dead",
        payloadJson: toJson({}),
        attemptCount: 5,
        maxAttempts: 5,
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    try {
      const queue = await getQueueBacklogSummary(inject("postgresDatabaseUrl"));
      const summary = buildInstanceHealthSummary({
        databaseStatus: "healthy",
        storageStatus: "healthy",
        worker: {
          status: "healthy",
          lastSeenAt: new Date().toISOString(),
          message: "test",
        },
        queue,
        reconciliation: {
          status: "healthy",
          runStatus: "succeeded",
          lastCompletedAt: null,
          missingOriginalCount: 0,
          orphanedStorageCount: 0,
          message: "test",
        },
        storageWarnings: {
          status: "healthy",
          freeBytes: 100n,
          totalBytes: 1000n,
          message: "test",
        },
        versionInfo: {
          currentVersion: "1.2.0",
          lastUpdateCheckAt: null,
          updateStatus: "unchecked",
          latestVersion: null,
        },
      });
      expect(summary).toMatchObject({
        ok: true,
        failures: [],
        operational: { status: "warning", incidents: ["DEAD_JOBS"] },
        queue: { status: "error", dead: 1, probeStatus: "healthy" },
      });
    } finally {
      await db
        .deleteFrom("BackgroundJob")
        .where("id", "=", job.id)
        .returning("id")
        .executeTakeFirstOrThrow();
    }
  });

  it("leaves a failed download zip out of the instance health", async () => {
    const job = await db
      .insertInto("BackgroundJob")
      .values({
        kind: "zip.archive.generate",
        status: "dead",
        payloadJson: toJson({}),
        attemptCount: 5,
        maxAttempts: 5,
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    try {
      const queue = await getQueueBacklogSummary(inject("postgresDatabaseUrl"));
      expect(queue).toMatchObject({ dead: 0, failed: 0, status: "healthy" });
    } finally {
      await db
        .deleteFrom("BackgroundJob")
        .where("id", "=", job.id)
        .returning("id")
        .executeTakeFirstOrThrow();
    }
  });
});

describe("storage admission on real PostgreSQL", () => {
  it("retries an expired uncommitted preparation without repeating bytes or quota", async () => {
    const fixture = await createOwner(14n);
    const key = randomUUID();
    const suffix = key.replaceAll("-", "");
    const sequence = `qa_prepare_timeout_${suffix}`;
    const fn = `qa_prepare_timeout_fn_${suffix}`;
    const trigger = `qa_prepare_timeout_trigger_${suffix}`;
    const fault = new Client({
      connectionString: inject("postgresDatabaseUrl"),
    });
    await fault.connect();
    try {
      await fault.query(`CREATE SEQUENCE ${sequence}`);
      await fault.query(`CREATE FUNCTION ${fn}() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          IF NEW."targetKey" LIKE '%${key}.txt' AND nextval('${sequence}') = 1 THEN
            PERFORM pg_sleep(6);
          END IF;
          RETURN NEW;
        END $$`);
      await fault.query(`CREATE TRIGGER ${trigger} BEFORE INSERT ON "StorageMutationStep"
        FOR EACH ROW EXECUTE FUNCTION ${fn}()`);
      const result = await upload(fixture, key);
      expect(
        Number(
          (await fault.query(`SELECT last_value FROM ${sequence}`)).rows[0]
            .last_value,
        ),
      ).toBe(2);
      expect(result.uploadedFiles).toHaveLength(1);
      const file = await db
        .selectFrom("File")
        .selectAll()
        .where("id", "=", result.uploadedFiles[0].id)
        .executeTakeFirstOrThrow();
      expect(
        await readFile(
          path.join(inject("postgresStorageRoot"), file.storageKey),
          "utf8",
        ),
      ).toBe("original bytes");
      const journal = await db
        .selectFrom("StorageMutation")
        .selectAll()
        .where("idempotencyKey", "=", `${key}:0`)
        .executeTakeFirstOrThrow();
      const steps = await db
        .selectFrom("StorageMutationStep")
        .select("attemptCount")
        .where("mutationId", "=", journal.id)
        .execute();
      expect(journal).toMatchObject({
        status: "succeeded",
        attemptCount: 1,
        reservedBytes: null,
      });
      expect(steps.map((step) => step.attemptCount)).toEqual([1]);
      expect(
        await countRows(
          db.selectFrom("File").where("ownerUserId", "=", fixture.owner.id),
        ),
      ).toBe(1);
      const replay = await upload(fixture, key);
      expect(replay.uploadedFiles[0].id).toBe(file.id);
      expect(
        Number(
          (await fault.query(`SELECT last_value FROM ${sequence}`)).rows[0]
            .last_value,
        ),
      ).toBe(2);
    } finally {
      await fault.query(
        `DROP TRIGGER IF EXISTS ${trigger} ON "StorageMutationStep"`,
      );
      await fault.query(`DROP FUNCTION IF EXISTS ${fn}()`);
      await fault.query(`DROP SEQUENCE IF EXISTS ${sequence}`);
      await fault.end();
    }
  }, 15000);

  it("preserves exact sizes, step order and JSON nulls in batched journal writes", async () => {
    const { owner } = await createOwner();
    const original = input(owner.id);
    const plan = {
      ...original,
      steps: original.steps.map((step) => ({
        ...step,
        expectedSizeBytes: 9_007_199_254_740_993n,
      })),
    };
    plan.steps.push({
      ...plan.steps[0],
      sourceKey: `tmp/${randomUUID()}`,
      targetKey: `files/${randomUUID()}`,
    });
    const prepared = await prepareStorageMutation({
      ...plan,
      entities: [
        { ...plan.entities[0], beforeJson: null, afterJson: { path: "first" } },
        { ...plan.entities[0], entityId: randomUUID(), afterJson: null },
      ],
    });
    try {
      expect(
        prepared.mutation.steps.map((step) => ({
          ordinal: step.ordinal,
          bytes: step.expectedSizeBytes,
        })),
      ).toEqual([
        { ordinal: 0, bytes: 9_007_199_254_740_993n },
        { ordinal: 1, bytes: 9_007_199_254_740_993n },
      ]);
      const rows = (
        await sql<{ entityId: string; sqlNull: boolean; jsonNull: boolean }>`
        SELECT "entityId", "beforeJson" IS NULL AS "sqlNull",
          COALESCE("beforeJson" = 'null'::jsonb, false) AS "jsonNull"
        FROM "StorageMutationEntity" WHERE "mutationId" = ${plan.id}
      `.execute(db)
      ).rows;
      expect(
        rows.find((row) => row.entityId === plan.entities[0].entityId),
      ).toMatchObject({ sqlNull: false, jsonNull: true });
      expect(
        rows.find((row) => row.entityId !== plan.entities[0].entityId),
      ).toMatchObject({ sqlNull: true, jsonNull: false });
    } finally {
      await db
        .deleteFrom("StorageMutation")
        .where("id", "=", plan.id)
        .returning("id")
        .executeTakeFirstOrThrow();
    }
  });

  it("rolls back the parent and every child when a batched child write fails", async () => {
    const { owner } = await createOwner();
    const plan = input(owner.id);
    await expect(
      prepareStorageMutation({
        ...plan,
        entities: [plan.entities[0], plan.entities[0]],
      }),
    ).rejects.toBeInstanceOf(StorageMutationConflictError);
    expect(await rowCounts(plan.id)).toEqual([0, 0, 0, 0]);
  });

  it("does not run work refused by a full storage pool and recovers the connection", async () => {
    let entered = 0;
    let markReady!: () => void;
    let release!: () => void;
    const ready = new Promise<void>((resolve) => {
      markReady = resolve;
    });
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const holders = Array.from({ length: 3 }, () =>
      getStorageDb()
        .transaction()
        .execute(async () => {
          if (++entered === 3) markReady();
          await held;
        }),
    );
    let callbackRan = false;
    try {
      await ready;
      await expect(
        runStorageTransaction(
          async () => {
            callbackRan = true;
          },
          { deadline: Date.now() + 200 },
        ),
      ).rejects.toBeInstanceOf(StorageAdmissionBusyError);
      expect(callbackRan).toBe(false);
    } finally {
      release();
      await Promise.all(holders);
    }
    await expect(
      runStorageTransaction((tx) =>
        tx.selectFrom("User").select("id").execute(),
      ),
    ).resolves.toBeInstanceOf(Array);
  });

  it("admits storage work while page reads occupy every general connection", async () => {
    const pool = getPostgresPool();
    const occupied = [];
    try {
      for (let i = 0; i < (pool.options.max ?? 10); i++) {
        occupied.push(await pool.connect());
      }
      await expect(
        runStorageTransaction((tx) =>
          tx.selectFrom("User").select("id").execute(),
        ),
      ).resolves.toBeInstanceOf(Array);
    } finally {
      for (const connection of occupied) connection.release();
    }
  });
  it("refuses a held quota row even for unlimited users without waiting for expiry", async () => {
    const { owner } = await createOwner();
    const release = await lockOwner(owner.id);
    const plan = input(owner.id);
    const start = Date.now();
    try {
      await expect(prepareStorageMutation(plan)).rejects.toBeInstanceOf(
        StorageAdmissionBusyError,
      );
      expect(Date.now() - start).toBeLessThan(1000);
      expect(await rowCounts(plan.id)).toEqual([0, 0, 0, 0]);
    } finally {
      await release();
    }
  });
  it("reuses one staged upload when the quota row becomes available", async () => {
    const fixture = await createOwner(100n);
    const release = await lockOwner(fixture.owner.id);
    let released = false;
    const timer = setTimeout(() => {
      released = true;
      void release();
    }, 350);
    try {
      const key = randomUUID();
      const result = await upload(fixture, key);
      expect(result.uploadedFiles).toHaveLength(1);
      const stored = await db
        .selectFrom("File")
        .selectAll()
        .where("id", "=", result.uploadedFiles[0].id)
        .executeTakeFirstOrThrow();
      expect(
        await readFile(
          path.join(inject("postgresStorageRoot"), stored.storageKey),
          "utf8",
        ),
      ).toBe("original bytes");
      expect(stored.contentChecksum).toBe(
        createHash("sha256").update("original bytes").digest("hex"),
      );
      expect(
        await countRows(
          db
            .selectFrom("StorageMutation")
            .where("idempotencyKey", "=", `${key}:0`),
        ),
      ).toBe(1);
      expect(
        await db
          .selectFrom("StorageMutationResource")
          .innerJoin(
            "StorageMutation",
            "StorageMutation.id",
            "StorageMutationResource.mutationId",
          )
          .select("StorageMutation.id")
          .where("StorageMutationResource.releasedAt", "is", null)
          .where("StorageMutation.ownerUserId", "=", fixture.owner.id)
          .execute(),
      ).toEqual([]);
      const replay = await upload(fixture, key);
      expect(replay.uploadedFiles[0].id).toBe(stored.id);
    } finally {
      clearTimeout(timer);
      if (!released) await release();
    }
  }, 10000);
  it("returns typed busy on sustained contention and removes unowned staging", async () => {
    const fixture = await createOwner();
    const release = await lockOwner(fixture.owner.id);
    const start = Date.now();
    const tmp = path.join(inject("postgresStorageRoot"), "tmp");
    const before = await readdir(tmp, { recursive: true }).catch(() => []);
    try {
      await expect(upload(fixture)).rejects.toBeInstanceOf(
        StorageAdmissionBusyError,
      );
      expect(Date.now() - start).toBeLessThan(6500);
      expect(
        await countRows(
          db.selectFrom("File").where("ownerUserId", "=", fixture.owner.id),
        ),
      ).toBe(0);
      expect(
        await countRows(
          db
            .selectFrom("StorageMutation")
            .where("ownerUserId", "=", fixture.owner.id),
        ),
      ).toBe(0);
      expect(await readdir(tmp, { recursive: true })).toEqual(before);
    } finally {
      await release();
    }
  }, 10000);
  it("cancels admission waiting without publishing a file", async () => {
    const fixture = await createOwner();
    const release = await lockOwner(fixture.owner.id);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 250);
    try {
      await expect(
        upload(fixture, randomUUID(), controller.signal),
      ).rejects.toBeInstanceOf(StorageAdmissionCancelledError);
      expect(
        await countRows(
          db.selectFrom("File").where("ownerUserId", "=", fixture.owner.id),
        ),
      ).toBe(0);
      expect(
        await countRows(
          db
            .selectFrom("StorageMutation")
            .where("ownerUserId", "=", fixture.owner.id),
        ),
      ).toBe(0);
    } finally {
      clearTimeout(timer);
      await release();
    }
  });
  it("keeps quota atomic under a shared-account burst", async () => {
    const fixture = await createOwner(42n);
    const results = await Promise.allSettled(
      Array.from({ length: 5 }, () => upload(fixture)),
    );
    expect(
      results.filter((result) => result.status === "fulfilled"),
    ).toHaveLength(3);
    for (const result of results)
      if (result.status === "rejected")
        expect(result.reason.code).toBe("USER_STORAGE_QUOTA_EXCEEDED");
    expect(
      (
        await db
          .selectFrom("File")
          .select(sql<bigint>`sum("sizeBytes")::bigint`.as("bytes"))
          .where("ownerUserId", "=", fixture.owner.id)
          .executeTakeFirstOrThrow()
      ).bytes,
    ).toBe(42n);
    expect(
      await countRows(
        db
          .selectFrom("StorageMutation")
          .where("ownerUserId", "=", fixture.owner.id)
          .where("status", "not in", ["succeeded", "aborted"]),
      ),
    ).toBe(0);
  }, 15000);
  it.each(["StorageMutation", "StorageMutationStep", "StorageMutationEntity"])(
    "aborts a delayed %s insert without foreign-key fallout",
    async (table) => {
      const { owner } = await createOwner();
      const plan = input(owner.id);
      await sql
        .raw(
          "CREATE FUNCTION admission_delay() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_sleep(5.5); RETURN NEW; END $$",
        )
        .execute(db);
      await sql
        .raw(
          `CREATE TRIGGER admission_delay BEFORE INSERT ON "${table}" FOR EACH ROW EXECUTE FUNCTION admission_delay()`,
        )
        .execute(db);
      try {
        await expect(prepareStorageMutation(plan)).rejects.toBeInstanceOf(
          StorageTransactionUnavailableError,
        );
        expect(await rowCounts(plan.id)).toEqual([0, 0, 0, 0]);
      } finally {
        await sql.raw(`DROP TRIGGER admission_delay ON "${table}"`).execute(db);
        await sql.raw("DROP FUNCTION admission_delay()").execute(db);
      }
    },
    10000,
  );
  it("saves nothing when the connection ends between the change and its steps", async () => {
    const { owner } = await createOwner();
    const plan = input(owner.id);
    await sql
      .raw(
        "CREATE FUNCTION end_connection() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_terminate_backend(pg_backend_pid()); RETURN NEW; END $$",
      )
      .execute(db);
    await sql
      .raw(
        'CREATE TRIGGER end_connection BEFORE INSERT ON "StorageMutation" FOR EACH ROW EXECUTE FUNCTION end_connection()',
      )
      .execute(db);
    try {
      await expect(prepareStorageMutation(plan)).rejects.toBeInstanceOf(
        StorageTransactionUnavailableError,
      );
      expect(await rowCounts(plan.id)).toEqual([0, 0, 0, 0]);
    } finally {
      await sql
        .raw('DROP TRIGGER end_connection ON "StorageMutation"')
        .execute(db);
      await sql.raw("DROP FUNCTION end_connection()").execute(db);
    }
  }, 5000);
  it("gives admitted metadata work its own transaction budget", async () => {
    const { owner, folder } = await createOwner();
    const plan = { ...input(owner.id), steps: [], entities: [] };
    await prepareStorageMutation(plan);
    const claimed = await claimStorageMutation({
      id: plan.id,
      leaseOwner: "metadata-budget-test",
    });
    expect(claimed).not.toBeNull();

    const result = await commitStorageMutationMetadata({
      mutationId: plan.id,
      ownerUserId: owner.id,
      leaseOwner: claimed!.leaseOwner,
      leaseToken: claimed!.leaseToken,
      callback: async (tx) => {
        // Longer than the admission window, within the transaction work budget.
        await sql`SELECT pg_sleep(3.2)::text`.execute(tx);
        return tx
          .updateTable("Folder")
          .set({ name: "Renamed" })
          .where("id", "=", folder.id)
          .returning(["id", "name"])
          .executeTakeFirstOrThrow();
      },
      resultJson: (updated) => ({ folderId: updated.id }),
    });

    expect(result.name).toBe("Renamed");
    expect(
      await db
        .selectFrom("Folder")
        .selectAll()
        .where("id", "=", folder.id)
        .executeTakeFirst(),
    ).toMatchObject({
      name: "Renamed",
    });
    expect(
      await db
        .selectFrom("StorageMutation")
        .selectAll()
        .where("id", "=", plan.id)
        .executeTakeFirst(),
    ).toMatchObject({
      status: "metadata_committed",
      reservedBytes: null,
      resultJson: { folderId: folder.id },
    });
  }, 10000);
  it("commits a claimed change while a same-account request waits for its path", async () => {
    const { owner } = await createOwner();
    const first = input(owner.id);
    await prepareStorageMutation(first);
    const claimed = await claimStorageMutation({
      id: first.id,
      leaseOwner: "path-wait-test",
    });
    expect(claimed).not.toBeNull();
    const attempts: unknown[] = [];
    const waiting = waitForStorageAdmission(
      (deadline) =>
        prepareStorageMutation(
          { ...input(owner.id), steps: first.steps },
          { deadline },
        ).catch((error) => {
          attempts.push(error);
          throw error;
        }),
      {
        ownerUserId: owner.id,
        retryable: (error) =>
          error instanceof StorageMutationConflictError &&
          error.code === "STORAGE_MUTATION_IN_PROGRESS",
      },
    ).catch((error) => error);
    await expect.poll(() => attempts.length).toBeGreaterThan(0);

    const started = Date.now();
    await commitStorageMutationMetadata({
      mutationId: first.id,
      ownerUserId: owner.id,
      leaseOwner: claimed!.leaseOwner,
      leaseToken: claimed!.leaseToken,
      callback: async () => null,
    });
    expect(Date.now() - started).toBeLessThan(1000);
    // The path stays owned until the first change is finalized, so the wait
    // runs to its deadline. It ends on the last attempt's answer, or on busy
    // when no time was left for one; both tell the client to retry.
    expect(await waiting).toMatchObject({
      code: expect.stringMatching(
        /^(STORAGE_MUTATION_IN_PROGRESS|STORAGE_ADMISSION_BUSY)$/,
      ),
    });
  }, 10000);
  it("commits a claimed change while new requests fill the waiting line", async () => {
    const { owner } = await createOwner();
    const plan = input(owner.id);
    await prepareStorageMutation(plan);
    const claimed = await claimStorageMutation({
      id: plan.id,
      leaseOwner: "full-line-test",
    });
    expect(claimed).not.toBeNull();
    let release!: () => void;
    const holder = waitForStorageAdmission(
      () => new Promise<void>((resolve) => (release = resolve)),
      { ownerUserId: owner.id },
    );
    await expect.poll(() => typeof release).toBe("function");
    const controller = new AbortController();
    const waiting = Array.from({ length: 32 }, () =>
      waitForStorageAdmission(async () => "new", {
        ownerUserId: owner.id,
        signal: controller.signal,
      }).catch((error) => error),
    );
    await expect(
      waitForStorageAdmission(async () => "new", { ownerUserId: owner.id }),
    ).rejects.toBeInstanceOf(StorageAdmissionBusyError);

    const commit = commitStorageMutationMetadata({
      mutationId: plan.id,
      ownerUserId: owner.id,
      leaseOwner: claimed!.leaseOwner,
      leaseToken: claimed!.leaseToken,
      callback: async () => null,
    });
    controller.abort();
    release();
    await holder;
    await commit;
    await Promise.all(waiting);
    expect(
      await db
        .selectFrom("StorageMutation")
        .selectAll()
        .where("id", "=", plan.id)
        .executeTakeFirst(),
    ).toMatchObject({ status: "metadata_committed" });
  }, 10000);
  it("bounds the entire transaction across multiple individually short queries", async () => {
    await expect(
      runStorageTransaction(
        async (tx) => {
          await sql`SELECT pg_sleep(2.6)::text`.execute(tx);
          await sql`SELECT pg_sleep(2.6)::text`.execute(tx);
        },
        { deadline: Date.now() + 1200 },
      ),
    ).rejects.toBeInstanceOf(StorageTransactionUnavailableError);
    expect(await countRows(db.selectFrom("User"))).toBeGreaterThan(0);
  }, 8000);
  it("lets admitted work finish after the waiting deadline", async () => {
    await expect(
      runStorageTransaction(
        async (tx) => {
          await sql`SELECT pg_sleep(1)::text`.execute(tx);
          return (await tx.selectFrom("User").select("id").execute()).length;
        },
        { deadline: Date.now() + 700 },
      ),
    ).resolves.toBeGreaterThan(0);
  }, 5000);
  it("classifies a session ending between statements before the client expires", async () => {
    const { folder } = await createOwner();
    let dependentWriteReached = false;
    let failure: unknown;
    try {
      await runStorageTransaction(
        async (tx) => {
          await tx
            .updateTable("Folder")
            .set({ name: "Uncommitted" })
            .where("id", "=", folder.id)
            .returning(["id", "name"])
            .executeTakeFirstOrThrow();
          await new Promise((resolve) => setTimeout(resolve, 5100));
          await tx
            .updateTable("Folder")
            .set({ name: "Must not commit" })
            .where("id", "=", folder.id)
            .returning(["id", "name"])
            .executeTakeFirstOrThrow();
          dependentWriteReached = true;
        },
        { deadline: Date.now() + 1500 },
      );
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(StorageTransactionUnavailableError);
    expect((failure as Error).cause).toMatchObject({
      message: "Client has encountered a connection error and is not queryable",
    });
    expect(dependentWriteReached).toBe(false);
    expect(
      await db
        .selectFrom("Folder")
        .selectAll()
        .where("id", "=", folder.id)
        .executeTakeFirst(),
    ).toMatchObject({
      name: "Files",
    });
    await expect(
      runStorageTransaction((tx) =>
        tx
          .updateTable("Folder")
          .set({ name: "Next transaction works" })
          .where("id", "=", folder.id)
          .returning(["id", "name"])
          .executeTakeFirstOrThrow(),
      ),
    ).resolves.toMatchObject({ name: "Next transaction works" });
  }, 10000);
});
