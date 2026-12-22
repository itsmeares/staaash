import { afterEach, describe, expect, it, vi } from "vite-plus/test";

const originalDatabaseUrl = process.env.DATABASE_URL;
const originalNodeEnv = process.env.NODE_ENV;
const dummyDatabaseUrl = "postgresql://staaash:staaash@localhost:5432/staaash";

const globalForDatabase = globalThis as typeof globalThis & {
  __staaashDatabase?: {
    uploadPool: {
      end(): Promise<void>;
    };
    db: {
      destroy(): Promise<void>;
    };
  };
};

const restoreEnv = () => {
  if (originalDatabaseUrl === undefined) {
    delete process.env.DATABASE_URL;
  } else {
    process.env.DATABASE_URL = originalDatabaseUrl;
  }

  if (originalNodeEnv === undefined) {
    delete process.env.NODE_ENV;
  } else {
    process.env.NODE_ENV = originalNodeEnv;
  }
};

const clearGlobalDatabase = async () => {
  if (!globalForDatabase.__staaashDatabase) {
    return;
  }

  await globalForDatabase.__staaashDatabase.uploadPool.end();
  await globalForDatabase.__staaashDatabase.db.destroy();
  delete globalForDatabase.__staaashDatabase;
};

const loadClientModule = async () => {
  vi.resetModules();
  return import("./client");
};

afterEach(async () => {
  await clearGlobalDatabase();
  restoreEnv();
  vi.resetModules();
});

describe("getDb", () => {
  it("does not throw when the module is imported without DATABASE_URL", async () => {
    delete process.env.DATABASE_URL;
    process.env.NODE_ENV = "test";

    await expect(loadClientModule()).resolves.toMatchObject({
      getDb: expect.any(Function),
    });
  });

  it("throws when DATABASE_URL is missing at call time", async () => {
    delete process.env.DATABASE_URL;
    process.env.NODE_ENV = "test";

    const { getDb } = await loadClientModule();

    expect(() => getDb()).toThrow(
      "DATABASE_URL is required before using the database.",
    );
  });

  it("returns the same instance on repeated calls in production", async () => {
    process.env.DATABASE_URL = dummyDatabaseUrl;
    process.env.NODE_ENV = "production";

    const { getDb, getPostgresPool, getStorageDb, getUploadPostgresPool } =
      await loadClientModule();
    expect(getPostgresPool()).toBe(getPostgresPool());
    expect(getUploadPostgresPool()).toBe(getUploadPostgresPool());
    expect(getUploadPostgresPool()).not.toBe(getPostgresPool());
    expect(getDb()).toBe(getDb());
    expect(getStorageDb()).not.toBe(getDb());

    await getUploadPostgresPool().end();
    await getDb().destroy();
  });

  it("keeps running when an idle connection dies, as on a PostgreSQL restart", async () => {
    process.env.DATABASE_URL = dummyDatabaseUrl;
    process.env.NODE_ENV = "production";
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { getDb, getPostgresPool, getUploadPostgresPool } =
      await loadClientModule();
    const closed = new Error(
      "terminating connection due to administrator command",
    );
    expect(() => getUploadPostgresPool().emit("error", closed)).not.toThrow();
    expect(() => getPostgresPool().emit("error", closed)).not.toThrow();
    warn.mockRestore();
    await getUploadPostgresPool().end();
    await getDb().destroy();
  });

  it("reuses the global cached instance in non-production across module reloads", async () => {
    process.env.DATABASE_URL = dummyDatabaseUrl;
    process.env.NODE_ENV = "development";

    const firstModule = await loadClientModule();
    const first = firstModule.getDb();
    const firstPool = firstModule.getPostgresPool();
    const firstUploadPool = firstModule.getUploadPostgresPool();
    const secondModule = await loadClientModule();
    const second = secondModule.getDb();

    expect(second).toBe(first);
    expect(secondModule.getPostgresPool()).toBe(firstPool);
    expect(secondModule.getUploadPostgresPool()).toBe(firstUploadPool);
    expect(secondModule.getStorageDb()).toBe(firstModule.getStorageDb());

    await first.destroy();
  });
});
