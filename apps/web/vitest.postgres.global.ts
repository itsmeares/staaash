import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { runMigrations } from "@staaash/db/migrate";
import { Client } from "pg";

export const POSTGRES_TEST_DATABASE_PREFIX = "staaash_test_";
const POSTGRES_TEST_STORAGE_PREFIX = "staaash-postgres-test-";

type GlobalSetupProject = {
  provide(key: string, value: string): void;
};

const parsePostgresUrl = (value: string) => {
  const url = new URL(value);
  if (!["postgres:", "postgresql:"].includes(url.protocol)) {
    throw new Error("POSTGRES_TEST_DATABASE_URL must use PostgreSQL.");
  }
  return url;
};

const generatedDatabaseName = () =>
  workerDatabaseName(
    `${POSTGRES_TEST_DATABASE_PREFIX}${randomUUID().replaceAll("-", "")}`,
    0,
  );

/** The database of one test worker, next to the prepared one it copies. */
export const workerDatabaseName = (databaseName: string, worker: number) =>
  `${databaseName.slice(0, -4)}${worker.toString(16).padStart(4, "0")}`;

export const databaseIdentifier = (databaseName: string) => {
  if (
    !new RegExp(`^${POSTGRES_TEST_DATABASE_PREFIX}[a-f0-9]{32}$`).test(
      databaseName,
    )
  ) {
    throw new Error("Refusing non-generated PostgreSQL test database.");
  }
  return `"${databaseName}"`;
};

export const assertIsolatedPostgresTestTarget = ({
  databaseUrl,
  databaseName,
}: {
  databaseUrl: string;
  databaseName: string;
}) => {
  const url = parsePostgresUrl(databaseUrl);
  databaseIdentifier(databaseName);
  if (decodeURIComponent(url.pathname.slice(1)) !== databaseName) {
    throw new Error("PostgreSQL test URL is not bound to generated database.");
  }
};

export const buildUrls = (baseUrl: string, databaseName: string) => {
  const controlUrl = parsePostgresUrl(baseUrl);
  controlUrl.searchParams.delete("schema");
  const isolatedUrl = new URL(controlUrl);
  isolatedUrl.pathname = `/${databaseName}`;
  assertIsolatedPostgresTestTarget({
    databaseUrl: isolatedUrl.toString(),
    databaseName,
  });
  return {
    controlUrl: controlUrl.toString(),
    isolatedUrl: isolatedUrl.toString(),
  };
};

/** Drops the prepared database and the copies the workers made of it. */
const dropGeneratedDatabases = async (
  controlUrl: string,
  databaseName: string,
) => {
  const client = new Client({ connectionString: controlUrl });
  await client.connect();
  try {
    const { rows } = await client.query<{ datname: string }>(
      "SELECT datname FROM pg_database WHERE starts_with(datname, $1)",
      [workerDatabaseName(databaseName, 0).slice(0, -4)],
    );
    for (const { datname } of rows)
      await client.query(
        `DROP DATABASE ${databaseIdentifier(datname)} WITH (FORCE)`,
      );
  } finally {
    await client.end();
  }
};

const removeGeneratedStorage = async (storageRoot: string) => {
  const resolvedRoot = path.resolve(storageRoot);
  if (
    path.dirname(resolvedRoot) !== path.resolve(os.tmpdir()) ||
    !path.basename(resolvedRoot).startsWith(POSTGRES_TEST_STORAGE_PREFIX)
  ) {
    throw new Error("Refusing non-generated PostgreSQL test storage cleanup.");
  }
  await rm(resolvedRoot, { recursive: true, force: true });
};

export default async function setup(project: GlobalSetupProject) {
  const baseUrl = process.env.POSTGRES_TEST_DATABASE_URL?.trim();
  if (!baseUrl) {
    throw new Error(
      "POSTGRES_TEST_DATABASE_URL is required; DATABASE_URL is never used as fallback.",
    );
  }

  const databaseName = generatedDatabaseName();
  const { controlUrl, isolatedUrl } = buildUrls(baseUrl, databaseName);
  const storageRoot = await mkdtemp(
    path.join(os.tmpdir(), POSTGRES_TEST_STORAGE_PREFIX),
  );
  const client = new Client({ connectionString: controlUrl });
  let databaseCreated = false;

  try {
    await client.connect();
    const versionResult = await client.query("SHOW server_version_num");
    const versionNumber = Number(versionResult.rows[0]?.server_version_num);
    if (
      !Number.isInteger(versionNumber) ||
      ![18, 19].includes(Math.floor(versionNumber / 10_000))
    ) {
      throw new Error(
        "PostgreSQL integration tests require PostgreSQL 18 or 19.",
      );
    }
    await client.query(
      `CREATE DATABASE ${databaseIdentifier(databaseName)} TEMPLATE template0`,
    );
    databaseCreated = true;
    await client.end();
    await runMigrations(isolatedUrl);
  } catch (error) {
    await client.end().catch(() => undefined);
    if (databaseCreated) {
      await dropGeneratedDatabases(controlUrl, databaseName).catch(
        () => undefined,
      );
    }
    await removeGeneratedStorage(storageRoot).catch(() => undefined);
    throw error;
  }

  project.provide("postgresControlUrl", controlUrl);
  project.provide("postgresDatabaseName", databaseName);
  project.provide("postgresStorageRoot", storageRoot);

  return async () => {
    let cleanupError: unknown;
    try {
      await dropGeneratedDatabases(controlUrl, databaseName);
    } catch (error) {
      cleanupError = error;
    }
    try {
      await removeGeneratedStorage(storageRoot);
    } catch (error) {
      cleanupError ??= error;
    }
    if (cleanupError) throw cleanupError;
  };
}
