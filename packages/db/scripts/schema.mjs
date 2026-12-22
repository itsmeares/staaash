// Writes what the migrations add up to: schema.sql to read, and the table types
// the queries are checked against. `--check` only compares, for CI.
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";

import { Client } from "pg";

import { runMigrations } from "../dist/migrate.js";

const base = process.env.POSTGRES_TEST_DATABASE_URL?.trim();
if (!base) throw new Error("POSTGRES_TEST_DATABASE_URL is required.");

const name = `staaash_test_${randomUUID().replaceAll("-", "")}`;
const url = new URL(base);
url.pathname = `/${name}`;

const connect = async (connectionString) => {
  const client = new Client({ connectionString });
  await client.connect();
  return client;
};

const TYPES = {
  text: "string",
  bool: "boolean",
  int4: "number",
  float8: "number",
  int8: "BigInteger",
  timestamptz: "Time",
  jsonb: "Json",
  uuid: "string",
  varchar: "string",
  tsvector: "string",
};

const typeOf = (column, enums) => {
  const known = TYPES[column.type.replace(/^_/, "")] ?? null;
  const type = known ?? (enums.has(column.type) ? column.type : null);
  if (!type)
    throw new Error(`No TypeScript type for ${column.table}.${column.name}.`);
  return column.type.startsWith("_") ? `${type}[]` : type;
};

const columnLine = (column, enums) => {
  const type = `${typeOf(column, enums)}${column.required ? "" : " | null"}`;
  // PostgreSQL works this one out itself, so nothing may write it.
  if (column.computed) return `  ${column.name}: Computed<${type}>;`;
  if (column.filled) return `  ${column.name}: Filled<${type}>;`;
  return `  ${column.name}: ${type};`;
};

const readTypes = async (client) => {
  const { rows: enumRows } = await client.query(`
    SELECT t.typname AS name, array_agg(e.enumlabel::text ORDER BY e.enumsortorder) AS labels
      FROM pg_type t JOIN pg_enum e ON e.enumtypid = t.oid
     WHERE t.typnamespace = 'public'::regnamespace GROUP BY 1 ORDER BY 1`);
  const { rows: columns } = await client.query(`
    SELECT c.relname AS table, a.attname AS name, t.typname AS type,
           a.attnotnull AS required, a.attgenerated <> '' AS computed,
           a.atthasdef OR a.attidentity <> '' AS filled
      FROM pg_attribute a
      JOIN pg_class c ON c.oid = a.attrelid JOIN pg_type t ON t.oid = a.atttypid
     WHERE c.relnamespace = 'public'::regnamespace AND c.relkind = 'r'
       AND a.attnum > 0 AND NOT a.attisdropped
       -- The update history belongs to migrate.ts. The other one is left over
       -- from a migration that older versions ran.
       AND c.relname NOT IN ('_prisma_migrations', '_UserStorageMigration')
     ORDER BY 1, a.attname`);
  const enums = new Set(enumRows.map((row) => row.name));
  const tables = Map.groupBy(columns, (column) => column.table);
  return `// Made by \`pnpm db:schema\` from the migrations. Do not edit.
import type { ColumnType } from "kysely";

import type { JsonText, JsonValue } from "../json";

type BigInteger = ColumnType<bigint, bigint | number>;
type Time = ColumnType<Date>;
type Json = ColumnType<JsonValue, JsonText>;
/** The database fills it in when an insert leaves it out. */
type Filled<T> =
  T extends ColumnType<infer S, infer I, infer U>
    ? ColumnType<S, I | undefined, U>
    : ColumnType<T, T | undefined, T>;
type Computed<T> =
  T extends ColumnType<infer S, infer _I, infer _U>
    ? ColumnType<S, never>
    : ColumnType<T, never>;

${enumRows
  .map(
    ({ name, labels }) =>
      `export type ${name} =\n${labels.map((label) => `  | "${label}"`).join("\n")};\n`,
  )
  .join("\n")}
${[...tables]
  .map(
    ([table, list]) =>
      `interface ${table} {\n${list.map((column) => columnLine(column, enums)).join("\n")}\n}\n`,
  )
  .join("\n")}
export interface DB {
${[...tables.keys()].map((table) => `  ${table}: ${table};`).join("\n")}
}
`;
};

// From the server's own major version: an older pg_dump refuses a newer server.
const readSchema = () =>
  execFileSync(
    "docker",
    `run --rm --network host postgres:18-alpine pg_dump --schema-only --no-owner --no-privileges --exclude-table=_prisma_migrations ${url.href}`.split(
      " ",
    ),
    { encoding: "utf8" },
  )
    // What changes with the pg_dump version and not with the schema.
    .replace(/^(?:--|SET |SELECT pg_catalog\.|\\(?:un)?restrict).*\n/gm, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim()
    .replace(
      /^/,
      "-- Made by `pnpm db:schema` from the migrations. Do not edit.\n\n",
    )
    .concat("\n");

// The names of 50 migrations say nothing here.
console.info = () => {};

const control = await connect(base);
let files;
try {
  await control.query(`CREATE DATABASE "${name}" TEMPLATE template0`);
  await runMigrations(url.href);
  const client = await connect(url.href);
  try {
    files = {
      "../src/generated/database.ts": await readTypes(client),
      "../schema.sql": readSchema(),
    };
  } finally {
    await client.end();
  }
} finally {
  await control.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
  await control.end();
}

const check = process.argv.includes("--check");
for (const [file, text] of Object.entries(files)) {
  const target = new URL(file, import.meta.url);
  if (!check) writeFileSync(target, text);
  else if (readFileSync(target, "utf8") !== text) {
    console.error(`${file} does not match the migrations. Run pnpm db:schema.`);
    process.exitCode = 1;
  }
}
