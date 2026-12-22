import { PrismaPg } from "@prisma/adapter-pg";
import { Kysely, PostgresDialect, type RawBuilder } from "kysely";
import { Pool, TypeOverrides, types } from "pg";

import type { DB } from "./generated/database";
import { Prisma, PrismaClient } from "./generated/prisma/client";
import { safeFilters } from "./safe-filters";

/** A connection to the database, or one of its transactions. */
export type Db = Kysely<DB>;

/** A piece of SQL to put into a query. */
export type Sql = RawBuilder<unknown>;

const globalForDatabase = globalThis as typeof globalThis & {
  __staaashDatabase?: ReturnType<typeof createDatabase>;
};

let productionDatabase: ReturnType<typeof createDatabase> | undefined;

// node-postgres hands out bigint as text, so that sums would join digits.
const typeParsers = new TypeOverrides();
typeParsers.setTypeParser(types.builtins.INT8, BigInt);

// The list queries' recursive CTEs push the planner's cost estimate past
// jit_above_cost, so PostgreSQL spends most of each run compiling code for
// work that takes a few milliseconds (Trash: 738 ms with JIT, 30 ms without).
// Staaash runs no query large enough to gain from JIT.
// An idle app still queries every few seconds through the worker's timers.
// With pg's 10 s idle timeout the pools opened about 10 new connections a
// minute, each one a new PostgreSQL process. At 60 s it is about one.
// Prisma sends and reads every time as UTC without saying so, but a Windows
// install's initdb takes the computer's zone. So each session asks for UTC.
// The tables are in "public", even when the user has a schema of its own.
const createPool = (
  connectionString: string,
  { max, waitMs }: { max?: number; waitMs?: number },
) => {
  const pool = new Pool({
    connectionString,
    options: "-c jit=off -c TimeZone=UTC -c search_path=public",
    idleTimeoutMillis: 60_000,
    // Without a limit a request waits for a free connection forever. Only an
    // upload part does: the parts before it hold theirs while their bytes
    // arrive, which takes minutes on a slow line.
    connectionTimeoutMillis: waitMs,
    max,
    types: typeParsers,
  });
  // An idle connection dies when PostgreSQL restarts. The pool drops it and
  // opens a new one; without a listener Node would exit instead.
  pool.on("error", (error) =>
    console.warn("[db] Idle PostgreSQL connection closed.", error.message),
  );
  // The pool stops listening while a connection is in use. One that dies then,
  // as at transaction_timeout, fails its query and must not end Node as well.
  pool.on("connect", (client) => client.on("error", () => {}));
  return pool;
};

class Dialect extends PostgresDialect {
  override createDriver() {
    const driver = super.createDriver();
    const rollback = driver.rollbackTransaction.bind(driver);
    // Undoing a change fails too when its connection died. The first error says
    // what went wrong, so that is the one to report. Kysely has already marked
    // the connection as unusable by then.
    driver.rollbackTransaction = (connection) =>
      rollback(connection).catch(() => {});
    return driver;
  }
}

const createKysely = (pool: Pool): Db =>
  new Kysely<DB>({ dialect: new Dialect({ pool }), plugins: [safeFilters] });

const GENERAL_WAIT_MS = 30_000;
const STORAGE_WAIT_MS = 5_000;

function createDatabase() {
  const connectionString = process.env.DATABASE_URL;

  if (!connectionString) {
    throw new Error("DATABASE_URL is required before using the database.");
  }

  const pool = createPool(connectionString, { waitMs: GENERAL_WAIT_MS });
  const storage = { max: 3, waitMs: STORAGE_WAIT_MS };
  return {
    pool,
    uploadPool: createPool(connectionString, { max: 3 }),
    db: createKysely(pool),
    storageDb: createKysely(createPool(connectionString, storage)),
    prisma: new PrismaClient({
      adapter: new PrismaPg(pool, { disposeExternalPool: true }),
    }),
    storagePrisma: new PrismaClient({
      adapter: new PrismaPg(createPool(connectionString, storage), {
        disposeExternalPool: true,
      }),
    }),
  };
}

function getDatabase() {
  if (process.env.NODE_ENV !== "production") {
    globalForDatabase.__staaashDatabase ??= createDatabase();
    return globalForDatabase.__staaashDatabase;
  }

  productionDatabase ??= createDatabase();
  return productionDatabase;
}

export const getDb = () => getDatabase().db;

/** Three connections of its own, so storage changes never wait behind pages. */
export const getStorageDb = () => getDatabase().storageDb;

export function getPrisma(): PrismaClient {
  return getDatabase().prisma;
}

export function getStoragePrisma(): PrismaClient {
  return getDatabase().storagePrisma;
}

export function getPostgresPool(): Pool {
  return getDatabase().pool;
}

export function getUploadPostgresPool(): Pool {
  return getDatabase().uploadPool;
}

export { sql } from "kysely";
export { toJson, type JsonValue } from "./json";
export { Prisma };
export type { PoolClient as PostgresPoolClient } from "pg";
export type {
  File,
  FileStorageStatus,
  Folder,
  PrismaClient,
  Session,
  ShareAccess,
  ShareLink,
  ShareSenderName,
  ShareTargetType,
  SystemSettings,
  User,
  UserPreference,
} from "./generated/prisma/client";
