import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import path from "node:path";

import { getDb, getPostgresPool } from "@staaash/db/client";
import { scheduleFileTextRead } from "@staaash/db/file-text";
import {
  ensureBackgroundJobScheduled,
  STAGING_CLEANUP_JOB_KIND,
} from "@staaash/db/jobs";
import { beforeAll, expect, it } from "vite-plus/test";

import { recoverStorageMutations } from "../../../worker/src/handlers/storage-mutation-recovery.js";
import { getStoragePath, getStorageRoot } from "../storage";
import { startBatchMove } from "./batch-move-request";
import { startClearTrash } from "./clear-trash";
import { createFilesService } from "./service";

// The database after each thing a person does to their drive: every row that
// was added, changed, or removed, in every table. Ids and times are replaced by
// stable names, so only a real difference in what is stored changes the file.

const db = getDb();
const service = createFilesService();
const CLIENT_DATE = new Date("2020-01-02T03:04:05.678Z");

type Row = Record<string, unknown>;
type Rows = Map<string, { table: string; row: Row }>;

const readRows = async (): Promise<Rows> => {
  const client = await getPostgresPool().connect();
  try {
    const { rows: tables } = await client.query<{ name: string; key: string }>(`
      SELECT c.relname AS name,
             string_agg(format('t.%I::text', a.attname), ' || '':'' || ') AS key
        FROM pg_class c
        JOIN pg_index i ON i.indrelid = c.oid AND i.indisprimary
        JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = ANY (i.indkey)
       WHERE c.relkind = 'r' AND c.relnamespace = 'public'::regnamespace
         AND c.relname NOT IN ('_prisma_migrations', 'Instance', 'SystemSettings')
       GROUP BY c.relname ORDER BY c.relname`);
    const found: Rows = new Map();
    for (const { name, key } of tables) {
      const { rows } = await client.query<{ key: string; row: Row }>(
        `SELECT ${key} AS key, to_jsonb(t) AS row FROM "${name}" t`,
      );
      for (const { key: id, row } of rows)
        found.set(`${name}:${id}`, { table: name, row });
    }
    return found;
  } finally {
    client.release();
  }
};

const GENERATED =
  /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|\bc[a-z0-9]{24}\b|\b[0-9a-f]{64}\b/g;
const TRASH_FOLDER =
  /\d{4}-\d{2}-\d{2} \d{2}-\d{2}-\d{2}\.\d{3} utc - ([^/]*) \(\d+\)/gi;
const TIME = /^\d{4}-\d{2}-\d{2}T[\d:.]+(Z|[+-][\d:]+)?$/;

/** A time without a zone holds UTC. */
const nameTime = (value: string) => {
  const time = new Date(
    /(Z|[+-]\d{2}:\d{2})$/.test(value) ? value : `${value}Z`,
  );
  return time.getTime() === CLIENT_DATE.getTime() ? "<client date>" : "<time>";
};

const withoutEmpty = (row: Row) =>
  Object.fromEntries(
    Object.entries(row)
      .filter(([, value]) => value !== null)
      .sort(([a], [b]) => (a < b ? -1 : 1)),
  );

const idOf = (row: Row, key: string) =>
  typeof row.id === "string" ? row.id : key;

const print = (value: unknown) =>
  JSON.stringify(value, (key, item: unknown) => {
    // One action saves its changes in any order.
    if (key === "seq") return "<seq>";
    // Its version depends on how long ago the folder last changed.
    if (key === "treeManifestDigest") return "<digest>";
    if (typeof item !== "string") return item;
    if (TIME.test(item)) return nameTime(item);
    // Inode numbers and file times of this computer.
    if (key === "expectedFileStat") return "<file stat>";
    return item.replace(TRASH_FOLDER, "<trashed at> - $1 (<number>)");
  });

const names = new Map<string, string>();
const lines: string[] = [];

/** Runs one action and writes down what it left in the database. */
const record = async <T>(title: string, action: () => Promise<T>) => {
  const before = await readRows();
  const result = await action();
  const after = await readRows();
  const changes: { table: string; id: unknown; text: string }[] = [];
  for (const [key, { table, row }] of after) {
    const old = before.get(key)?.row;
    if (!old) {
      changes.push({
        table,
        id: row.id,
        text: `+ ${table} ${print(withoutEmpty(row))}`,
      });
      continue;
    }
    const changed = Object.keys(row)
      .sort()
      .filter(
        (column) =>
          print(row[column]) !== print(old[column]) ||
          JSON.stringify(row[column]) !== JSON.stringify(old[column]),
      );
    if (changed.length > 0)
      changes.push({
        table,
        id: row.id,
        text: `~ ${table} ${idOf(row, key)} ${print(
          Object.fromEntries(changed.map((column) => [column, row[column]])),
        )}`,
      });
  }
  for (const [key, { table, row }] of before)
    if (!after.has(key))
      changes.push({
        table,
        id: row.id,
        text: `- ${table} ${idOf(row, key)}`,
      });

  const name = (text: string, whenNew: (id: string) => string) =>
    text.replace(GENERATED, (id) => names.get(id) ?? whenNew(id));
  const give = (id: string, table: string) => {
    if (!names.has(id)) names.set(id, `<${table} ${names.size + 1}>`);
    return names.get(id)!;
  };
  const inOrder = () =>
    changes
      .map((change) => ({ ...change, order: name(change.text, () => "<new>") }))
      .sort((a, b) => (a.order < b.order ? -1 : a.order > b.order ? 1 : 0));
  // Two rows can differ only in an id that has no name yet. Naming the clearly
  // different rows first tells those two apart.
  for (;;) {
    const unnamed = inOrder().filter(
      ({ id }) =>
        typeof id === "string" &&
        !names.has(id) &&
        id.replace(GENERATED, "") === "",
    );
    const next =
      unnamed.find(
        (row) =>
          unnamed.filter((other) => other.order === row.order).length === 1,
      ) ?? unnamed[0];
    if (!next) break;
    give(next.id as string, next.table);
  }
  lines.push(
    `## ${title}`,
    ...inOrder().map(({ text }) => name(text, (id) => give(id, "id"))),
    "",
  );
  return result;
};

const storagePaths = () => {
  const root = getStorageRoot();
  return {
    filesRoot: root,
    tmpRoot: path.join(root, "tmp"),
    heartbeatPath: path.join(root, "tmp", "worker-heartbeat.json"),
    pendingDeleteRoot: path.join(root, "tmp", "pending-delete"),
    uploadStagingTtlMs: 1,
  };
};

const ownerId = randomUUID();
const actor = { actorUserId: ownerId, actorRole: "member" as const };
let rootId: string;

beforeAll(async () => {
  await db
    .insertInto("Instance")
    .values({
      id: "singleton",
      name: "Test drive",
      authSecret: "test-only",
      storageProtocolVersion: 2,
    })
    .execute();
  await db
    .insertInto("User")
    .values({
      id: ownerId,
      email: "person@stored-rows.test",
      storageId: ownerId,
      passwordHash: "test-only",
      storageLimitBytes: 1_000n,
    })
    .execute();
  const root = await db
    .insertInto("Folder")
    .values({ ownerUserId: ownerId, name: "Files", isFilesRoot: true })
    .returningAll()
    .executeTakeFirstOrThrow();
  rootId = root.id;
  names.set(ownerId, "<owner>");
  names.set(root.id, "<root>");
  await mkdir(getStoragePath(`files/${ownerId}`), { recursive: true });
});

const upload = (
  names: string[],
  text: string,
  options: {
    folderId?: string;
    conflictStrategy?: "fail" | "safeRename" | "replace";
    clientModifiedAt?: Date;
  } = {},
) =>
  service.uploadFiles({
    ...actor,
    folderId: options.folderId ?? rootId,
    items: names.map((name) => ({
      clientKey: name,
      originalName: name,
      conflictStrategy: options.conflictStrategy ?? "fail",
      clientModifiedAt: options.clientModifiedAt,
      idempotencyKey: `upload ${name} ${text}`,
      file: new File([text], name, { type: "text/plain" }),
    })),
  });

it("stores the same rows for each thing a person does", async () => {
  const folder = async (name: string, parentId = rootId) =>
    (
      await service.createFolder({
        ...actor,
        parentId,
        name,
        idempotencyKey: `folder ${name}`,
      })
    ).folder;

  // An upload starts these two without waiting for them, and only when they are
  // not queued yet. Queueing them first keeps them out of the later actions.
  await record("Queue the jobs that follow an upload", async () => {
    await scheduleFileTextRead();
    await ensureBackgroundJobScheduled({
      kind: STAGING_CLEANUP_JOB_KIND,
      runAt: new Date(),
    });
  });
  const photos = await record("Make a folder", () => folder("Photos"));
  const trip = await record("Make a folder inside it", () =>
    folder("Trip", photos.id),
  );
  const { uploadedFiles } = await record("Upload two files", () =>
    upload(["a.txt", "b.txt"], "first", { clientModifiedAt: CLIENT_DATE }),
  );
  const [a, b] = uploadedFiles.map(({ id }) => ({ id })) as [
    { id: string },
    { id: string },
  ];
  const {
    uploadedFiles: [inTrip],
  } = await record("Upload one file into a folder, without its date", () =>
    upload(["c.txt"], "third", { folderId: trip.id }),
  );
  await record("Send the same upload again", () =>
    upload(["c.txt"], "third", { folderId: trip.id }),
  );
  await record("Replace a file", () =>
    upload(["a.txt"], "second text", { conflictStrategy: "replace" }),
  );
  await record("Upload a taken name and keep both", () =>
    upload(["a.txt"], "both", { conflictStrategy: "safeRename" }),
  );
  await record("Upload a taken name and refuse", () =>
    upload(["a.txt"], "refused"),
  );
  await record("Upload more than the storage limit", () =>
    upload(["big.txt"], "x".repeat(2_000)).catch(() => undefined),
  );
  const version = await db
    .selectFrom("FileVersion")
    .selectAll()
    .where("fileId", "=", a.id)
    .executeTakeFirstOrThrow();
  await record("Restore an older version", () =>
    service.restoreFileVersion({
      ...actor,
      fileId: a.id,
      versionId: version.id,
      idempotencyKey: "restore version",
    }),
  );
  const rename = () =>
    service.renameFile({
      ...actor,
      fileId: b.id,
      name: "renamed.txt",
      idempotencyKey: "rename b",
    });
  await record("Rename a file", rename);
  await record("Send the same rename again", rename);
  await record("Rename a folder with a file inside", () =>
    service.renameFolder({
      ...actor,
      folderId: photos.id,
      name: "Pictures",
      idempotencyKey: "rename photos",
    }),
  );
  await record("Color a folder", () =>
    service.setFolderAppearance({
      ...actor,
      folderId: photos.id,
      color: "blue",
    }),
  );
  await record("Move a file", () =>
    service.moveFile({
      ...actor,
      fileId: b.id,
      destinationFolderId: photos.id,
      idempotencyKey: "move b",
    }),
  );
  await record("Move a folder", () =>
    service.moveFolder({
      ...actor,
      folderId: trip.id,
      destinationFolderId: rootId,
      idempotencyKey: "move trip",
    }),
  );
  await record("Move several items in the worker", async () => {
    await startBatchMove({
      ownerUserId: ownerId,
      idempotencyKey: "batch move",
      request: {
        destinationFolderId: photos.id,
        items: [{ kind: "folder", id: trip.id }],
      } as never,
      access: { lockedOpen: false, browser: true },
    });
    await recoverStorageMutations({
      kinds: ["batch_move"],
      storagePaths: storagePaths(),
    });
  });
  await record("Copy a file and a folder", () =>
    service.copyItems({
      ...actor,
      destinationFolderId: rootId,
      items: [
        { kind: "file", id: a.id },
        { kind: "folder", id: trip.id },
      ],
    }),
  );
  await record("Move a file to trash", () =>
    service.trashFile({ ...actor, fileId: a.id, idempotencyKey: "trash a" }),
  );
  await record("Restore the file", () =>
    service.restoreFile({
      ...actor,
      fileId: a.id,
      idempotencyKey: "restore a",
    }),
  );
  await record("Move a folder to trash", () =>
    service.trashFolder({
      ...actor,
      folderId: trip.id,
      idempotencyKey: "trash trip",
    }),
  );
  await record("Restore the folder", () =>
    service.restoreFolder({
      ...actor,
      folderId: trip.id,
      idempotencyKey: "restore trip",
    }),
  );
  await service.trashFile({
    ...actor,
    fileId: inTrip!.id,
    idempotencyKey: "trash c",
  });
  await record("Delete a trashed file for good", () =>
    service.deleteFile({
      ...actor,
      fileId: inTrip!.id,
      idempotencyKey: "delete c",
    }),
  );
  await service.trashFolder({
    ...actor,
    folderId: trip.id,
    idempotencyKey: "trash trip again",
  });
  await record("Empty the trash in the worker", async () => {
    await startClearTrash(actor, "empty trash");
    await recoverStorageMutations({
      kinds: ["clear_trash"],
      storagePaths: storagePaths(),
    });
  });

  await expect(lines.join("\n")).toMatchFileSnapshot(
    "./stored-rows.postgres.txt",
  );
}, 120_000);
