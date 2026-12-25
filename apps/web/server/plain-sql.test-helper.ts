import { createHash, randomUUID } from "node:crypto";
import { access, mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

import { getPostgresPool } from "@staaash/db/client";

import { getStoragePath } from "./storage";

// Tests that must keep meaning the same while the query code changes set up and
// read their rows with plain SQL.

type Row = Record<string, unknown>;

export const sql = async <T extends object = Row>(
  text: string,
  values: unknown[] = [],
) => (await getPostgresPool().query<T>(text, values)).rows;

const toParameter = (value: unknown) => {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "bigint") return String(value);
  return value !== null && typeof value === "object"
    ? JSON.stringify(value)
    : value;
};

let columnsWithoutDefault: Promise<Set<string>> | undefined;
const loadColumnsWithoutDefault = async () =>
  new Set(
    (
      await sql<{ name: string }>(`
        SELECT table_name || '.' || column_name AS name
          FROM information_schema.columns
         WHERE table_schema = 'public' AND column_default IS NULL
           AND column_name IN ('id', 'updatedAt')`)
    ).map(({ name }) => name),
  );

/** Adds one row. The table fills in `id` and `updatedAt` where it can. */
export const insert = async (table: string, values: Row) => {
  const needed = await (columnsWithoutDefault ??= loadColumnsWithoutDefault());
  const entries = Object.entries({
    ...(needed.has(`${table}.id`) && { id: randomUUID() }),
    ...(needed.has(`${table}.updatedAt`) && { updatedAt: new Date() }),
    ...values,
  });
  const columns = entries.map(([name]) => `"${name}"`).join(", ");
  const places = entries.map((_, index) => `$${index + 1}`).join(", ");
  const [saved] = await sql<{ row: Row & { id: string } }>(
    `WITH saved AS (INSERT INTO "${table}" (${columns}) VALUES (${places}) RETURNING *)
     SELECT to_jsonb(saved) AS row FROM saved`,
    entries.map(([, value]) => toParameter(value)),
  );
  return saved!.row;
};

/** Every row that matches, as PostgreSQL prints it. Times stay text. */
export const rows = async (table: string, where = "true", values?: unknown[]) =>
  (
    await sql<{ row: Row }>(
      `SELECT to_jsonb(t) AS row FROM "${table}" t WHERE ${where}`,
      values,
    )
  ).map(({ row }) => row);

export const row = async (table: string, id: string) =>
  (await rows(table, "id = $1", [id]))[0] ?? null;

export const createInstance = (values: Row = {}) =>
  insert("Instance", {
    id: "singleton",
    name: "Test drive",
    authSecret: "test-only",
    storageProtocolVersion: 2,
    ...values,
  });

/** A person with an empty Files folder. */
export const createOwner = async (values: Row = {}) => {
  const id = randomUUID();
  const email = `${id}@plain-sql.test`;
  await insert("User", {
    id,
    email,
    storageId: id,
    passwordHash: "test-only",
    ...values,
  });
  const root = await insert("Folder", {
    ownerUserId: id,
    name: "Files",
    isFilesRoot: true,
  });
  await mkdir(getStoragePath(`files/${id}`), { recursive: true });
  return {
    id,
    email,
    rootId: root.id,
    actor: { actorUserId: id },
  };
};

/** A person who finished the first-run steps, so the app lets them in. */
export const createOnboardedOwner = async (values?: Row) => {
  const owner = await createOwner(values);
  await insert("UserPreference", {
    userId: owner.id,
    onboardingCompletedAt: new Date(),
  });
  return owner;
};

export const createFolder = (
  owner: { id: string },
  parentId: string,
  name: string,
) => insert("Folder", { ownerUserId: owner.id, parentId, name });

export const exists = (storageKey: string) =>
  access(getStoragePath(storageKey)).then(
    () => true,
    () => false,
  );

/** A file with its bytes on disk. */
export const createStoredFile = async (
  owner: { id: string },
  folderId: string,
  name: string,
  values: Row = {},
) => {
  const storageKey = `files/${owner.id}/${name}`;
  const bytes = Buffer.from(`bytes of ${name}`);
  await mkdir(path.dirname(getStoragePath(storageKey)), { recursive: true });
  await writeFile(getStoragePath(storageKey), bytes);
  const file = await insert("File", {
    ownerUserId: owner.id,
    folderId,
    originalName: path.basename(name),
    storageKey,
    mimeType: "text/plain",
    sizeBytes: bytes.length,
    contentChecksum: createHash("sha256").update(bytes).digest("hex"),
    ...values,
  });
  return {
    ...file,
    storageKey: file.storageKey as string,
    contentChecksum: file.contentChecksum as string,
  };
};
