import { setTimeout as delay } from "node:timers/promises";

import { type Db, getDb, sql } from "@staaash/db/client";
import { holdStorageAdmission } from "@staaash/db/storage-mutations";
import { storageSqlState } from "@staaash/db/storage-transactions";

import { runProcess } from "../process.js";

export type StoredItem = {
  storageKey: string;
  checksum: string | null;
  sizeBytes: bigint;
  missing: boolean;
  /** Its bytes on the main disk were found to be wrong. */
  damaged: boolean;
  /** In Locked, so its name stays out of what the owner reads. */
  locked: boolean;
  /** Found on the disk for a change that stopped halfway. No row names it. */
  unlisted?: true;
};

/** A path of a change that waits for a retry or for the owner. */
type UnsettledPath = { id: string; leaseToken: bigint; key: string };

export type BackupSnapshot = {
  /** Every original, trashed file and older version at this moment. */
  items: StoredItem[];
  /** Every folder, also the empty ones. */
  folderKeys: string[];
  unsettled: UnsettledPath[];
  /** A change is between its first and last step after all. */
  isChanging: boolean;
  dumpDatabase: (target: string, signal: AbortSignal) => Promise<void>;
};

// New changes wait up to five seconds for the lock before they are refused,
// so it is never held for longer than this.
const HOLD_MS = 3_000;
const QUIET_ATTEMPTS = 60;
const QUIET_RETRY_MS = 5_000;
const DUMP_TIMEOUT_MS = 6 * 60 * 60 * 1000;

export const listStoredItems = async (client: Db = getDb()) =>
  (
    await sql<StoredItem>`
      WITH stored AS (
        SELECT file.*, coalesce(folder.locked OR entry.locked, false) AS locked
          FROM "File" file
          LEFT JOIN "Folder" folder ON folder.id = file."folderId"
          LEFT JOIN "TrashEntry" entry ON entry.id = file."trashEntryId"
      )
      SELECT "storageKey", "contentChecksum" AS checksum, "sizeBytes",
             "storageStatus" = 'missing' AS missing,
             "storageDamagedAt" IS NOT NULL AS damaged, locked FROM stored
      UNION ALL
      SELECT version."storageKey", version."contentChecksum", version."sizeBytes",
             false, false, stored.locked
        FROM "FileVersion" version JOIN stored ON stored.id = version."fileId"
    `.execute(client)
  ).rows;

// Trash that older versions made has no path of its own, so its empty folders
// are left out. Nothing moves those.
const listFolderKeys = async (client: Db) =>
  (
    await sql<{ key: string }>`
      WITH RECURSIVE tree AS (
        SELECT folder.id, folder."trashEntryId", 'files/' || owner."storageId" AS key
          FROM "Folder" folder JOIN "User" owner ON owner.id = folder."ownerUserId"
         WHERE folder."isFilesRoot"
        UNION ALL
        SELECT folder.id, folder."trashEntryId", entry."storageRootKey"
          FROM "TrashEntry" entry JOIN "Folder" folder ON folder.id = entry."rootEntityId"
         WHERE entry."rootKind" = 'folder' AND entry."layoutVersion" = 'isolated'
           AND entry."storageRootKey" IS NOT NULL
        UNION ALL
        SELECT child.id, child."trashEntryId", tree.key || '/' || child.name
          FROM "Folder" child JOIN tree ON child."parentId" = tree.id
         WHERE child."trashEntryId" IS NOT DISTINCT FROM tree."trashEntryId"
      ) SELECT key FROM tree
    `.execute(client)
  ).rows.map(({ key }) => key);

// A clean-up that failed waits for its next try too. Its rows are already right.
const waitsForItsNextTry = sql`(mutation.status IN ('retrying', 'recovery_required') OR (
  mutation.status IN ('metadata_committed', 'finalizing')
  AND mutation."leaseExpiresAt" IS NULL AND mutation."nextAttemptAt" IS NOT NULL
))`;

// Once a change is written down, its files are where the rows say and other
// changes may take their place. Only what it still has to delete is left over.
const listUnsettledPaths = async (client: Db) =>
  (
    await sql<UnsettledPath>`
      SELECT DISTINCT mutation.id, mutation."leaseToken", key FROM "StorageMutation" mutation
        JOIN "StorageMutationStep" step ON step."mutationId" = mutation.id
        CROSS JOIN LATERAL (VALUES (step."sourceKey"), (step."targetKey")) AS paths(key)
       WHERE ${waitsForItsNextTry} AND key IS NOT NULL
         AND (mutation."metadataCommittedAt" IS NULL OR step.action LIKE 'delete_%')
    `.execute(client)
  ).rows;

/** Whether one of these changes was tried again, which may move its files. */
export const wasTriedAgain = async (paths: UnsettledPath[]) => {
  for (const { id, leaseToken } of paths) {
    const same = await getDb()
      .selectFrom("StorageMutation")
      .select("id")
      .where("id", "=", id)
      .where("leaseToken", "=", leaseToken)
      .executeTakeFirst();
    if (!same) return true;
  }
  return false;
};

/**
 * Whether a change that began, or was tried again, since the frozen moment has
 * this path in its hands. It moves files before it writes that down.
 */
export const isBeingMoved = async (
  storageKey: string,
  unsettled: UnsettledPath[],
) =>
  (
    await sql<{ moving: boolean }>`
      SELECT EXISTS (
        SELECT 1 FROM "StorageMutation" mutation
          JOIN "StorageMutationStep" step ON step."mutationId" = mutation.id
          CROSS JOIN LATERAL (VALUES (step."sourceKey"), (step."targetKey")) AS paths(key)
         WHERE mutation.status NOT IN ('succeeded', 'aborted')
           AND (key = ${storageKey} OR starts_with(${storageKey}, key || '/'))
           AND mutation.id || ' ' || mutation."leaseToken" <> ALL (${unsettled.map(({ id, leaseToken }) => `${id} ${leaseToken}`)}::text[])
      ) AS moving
    `.execute(getDb())
  ).rows[0]!.moving;

/**
 * A change between its first and last step has files and rows that do not match
 * yet. One that waits for its next try or for the owner stays like that, so it
 * is not worth waiting for: its files are backed up where they are.
 */
const isChanging = async (client: Db) =>
  (
    await sql<{ busy: boolean }>`
      SELECT EXISTS (
        SELECT 1 FROM "StorageMutation" mutation WHERE mutation.status IN
          ('preparing', 'prepared', 'running', 'metadata_committed', 'finalizing')
          AND NOT ${waitsForItsNextTry}
      ) AS busy
    `.execute(client)
  ).rows[0]!.busy;

/** Runs `take` while no file change is halfway. */
const atQuietMoment = async (
  take: () => Promise<void>,
  signal: AbortSignal,
) => {
  for (let attempt = 0; attempt < QUIET_ATTEMPTS; attempt += 1) {
    signal.throwIfAborted();
    const taken = await getDb()
      .transaction()
      .execute(async (tx) => {
        await sql`SET LOCAL lock_timeout = ${sql.lit(HOLD_MS)}`.execute(tx);
        await holdStorageAdmission(tx);
        const giveUpAt = Date.now() + HOLD_MS;
        while (await isChanging(tx)) {
          if (Date.now() > giveUpAt) return false;
          await delay(50);
        }
        await take();
        return true;
      })
      .catch((error: unknown) => {
        if (storageSqlState(error) === "55P03") return false;
        throw error;
      });
    if (taken) return;
    await delay(QUIET_RETRY_MS, undefined, { signal });
  }
  throw new Error("Files kept changing, so there was no moment to back up.");
};

export const pgEnvironment = () => {
  const url = new URL(process.env.DATABASE_URL!);
  return {
    ...process.env,
    PGHOST: url.hostname,
    PGPORT: url.port || "5432",
    PGUSER: decodeURIComponent(url.username),
    // Not on the command line, where every program on the computer can read it.
    PGPASSWORD: decodeURIComponent(url.password),
    // The way the app itself reads the name.
    PGDATABASE: decodeURI(url.pathname.slice(1)),
    PGSSLMODE: url.searchParams.get("sslmode") ?? process.env.PGSSLMODE,
  };
};

/** Its message is also for the restore page, which anyone can open. */
export class PlainError extends Error {}

export const runPostgresTool = async (
  tool: "pg_dump" | "pg_restore",
  args: string[],
  signal: AbortSignal,
) => {
  const { code, stderr } = await runProcess(
    process.env.PG_BIN ? `${process.env.PG_BIN}/${tool}` : tool,
    args,
    { signal, timeoutMs: DUMP_TIMEOUT_MS, env: pgEnvironment() },
  );
  if (code === 0) return;
  // Both tools refuse a database that is newer than they are.
  const tooNew = /version mismatch[^]*server version: (\d+)/.exec(stderr)?.[1];
  if (tooNew)
    throw new PlainError(
      `This version of Staaash can't ${tool === "pg_dump" ? "back up" : "restore to"} PostgreSQL ${tooNew}, only 18 and 19. Update Staaash.`,
    );
  throw new Error(`${tool} failed: ${stderr.trim() || `exit code ${code}`}`);
};

/**
 * Freezes the database at a moment when no change is halfway, and works from
 * that. The drive stays in use: file changes wait only until the moment is
 * taken, not while the database is written out.
 */
export const withBackupSnapshot = <T>(
  work: (snapshot: BackupSnapshot) => Promise<T>,
  signal: AbortSignal,
) =>
  // Taken before the lock. File changes must not wait for a free connection.
  getDb()
    .connection()
    .execute((connection) => freezeAndWork(connection, work, signal));

const freezeAndWork = async <T>(
  connection: Db,
  work: (snapshot: BackupSnapshot) => Promise<T>,
  signal: AbortSignal,
) => {
  let frozen = () => {};
  let failed: (error: unknown) => void = () => {};
  const isFrozen = new Promise<void>((resolve, reject) => {
    frozen = resolve;
    failed = reject;
  });
  let result: Promise<T> | undefined;
  await atQuietMoment(async () => {
    // A transaction of its own. The one with the lock saw the database before
    // it got the lock, so its view may be older than the last change.
    result = connection
      .transaction()
      .setIsolationLevel("repeatable read")
      .execute(async (tx) => {
        const { rows } = await sql<{ id: string }>`
          SELECT pg_export_snapshot() AS id`.execute(tx);
        frozen();
        return work({
          items: await listStoredItems(tx),
          folderKeys: await listFolderKeys(tx),
          unsettled: await listUnsettledPaths(tx),
          // The retry of an upload does not wait for the lock.
          isChanging: await isChanging(tx),
          dumpDatabase: (target, stop) =>
            runPostgresTool(
              "pg_dump",
              [
                "--format=custom",
                "--no-owner",
                "--no-privileges",
                `--snapshot=${rows[0]!.id}`,
                `--file=${target}`,
              ],
              stop,
            ),
        });
      });
    result.catch(failed);
    await isFrozen;
  }, signal).catch(async (error: unknown) => {
    // Never leave a half-done backup writing while the next try starts.
    await result?.catch(() => undefined);
    throw error;
  });
  return result!;
};
