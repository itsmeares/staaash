import { createHash } from "node:crypto";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { getPostgresPool } from "@staaash/db/client";
import { cancelRestore, readRestore, retryRestore } from "@staaash/db/restores";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { waitForFirstUse } from "../../worker/src/backup/first-use.js";
import { getWorkerStoragePaths } from "../../worker/src/storage-maintenance.js";
import { app } from "./http/app";
import { createInstance, rows, sql } from "./plain-sql.test-helper";
import { getStoragePath } from "./storage";

// The real worker, web server, database and disks. Only pg_restore is
// replaced: this computer may not have it. The stand-in makes the tables again
// and runs the SQL a test wrote as its dump. The Docker tests run the real one.
const tool = vi.hoisted(() => ({
  fail: "",
  during: async () => {},
  migrations: [] as { name: string }[],
}));

vi.mock("../../worker/src/process.js", () => ({
  runProcess: async (_tool: string, args: string[]) => {
    if (args[0] === "--list") return { code: 0, stderr: "" };
    await tool.during();
    if (tool.fail) return { code: 1, stderr: tool.fail };
    const migrations = path.resolve(
      import.meta.dirname,
      "../../../packages/db/prisma/migrations",
    );
    const dump = await readFile(args.at(-1)!, "utf8");
    const client = await getPostgresPool().connect();
    try {
      await client.query(`
        CREATE TABLE "_prisma_migrations" (
          id TEXT PRIMARY KEY, checksum TEXT NOT NULL, finished_at TIMESTAMPTZ,
          migration_name TEXT NOT NULL, logs TEXT, rolled_back_at TIMESTAMPTZ,
          started_at TIMESTAMPTZ NOT NULL DEFAULT now(),
          applied_steps_count INTEGER NOT NULL DEFAULT 0)`);
      for (const { name } of tool.migrations) {
        await client.query(
          await readFile(path.join(migrations, name, "migration.sql"), "utf8"),
        );
        await client.query(
          `INSERT INTO "_prisma_migrations" (id, checksum, migration_name, finished_at)
           VALUES ($1, '', $1, now())`,
          [name],
        );
      }
      await client.query(dump);
    } finally {
      client.release();
    }
    return { code: 0, stderr: "" };
  },
}));

const OWNER = "0198c0de-0000-7000-8000-000000000001";
const FILES = {
  [`files/${OWNER}/Trip/a.txt`]: "first",
  [`files/${OWNER}/b.restoring`]: "second",
  [`.trash/${OWNER}/entry/c.txt`]: "third",
};
const DUMP = `
  INSERT INTO "Instance" (id, name, "authSecret") VALUES ('singleton', 'Old drive', 'old secret');
  INSERT INTO "User" (id, email, "storageId", "passwordHash", "isOwner", "isAdmin")
    VALUES ('${OWNER}', 'old@staaash.test', '${OWNER}', 'x', true, true);
  INSERT INTO "Folder" ("ownerUserId", name, "isFilesRoot") VALUES ('${OWNER}', 'Files', true);
  INSERT INTO "Session" (id, "userId", "tokenHash", "expiresAt") VALUES ('browser', '${OWNER}', 'b', now() + interval '1 day');
  INSERT INTO "Session" (id, "userId", "tokenHash", "expiresAt", "deviceName") VALUES ('laptop', '${OWNER}', 'l', now() + interval '1 day', 'Laptop');
  INSERT INTO "BackgroundJob" (id, kind, status, "runAt", "payloadJson") VALUES ('was-running', 'backup.run', 'running', now(), '{}');
  INSERT INTO "ZipArchive" ("userId", "contentKey", "idsJson", status, "expiresAt") VALUES ('${OWNER}', 'k', '[]', 'ready', now() + interval '1 day');
  INSERT INTO "StorageMutation" (id, kind, status, "ownerUserId", "intentJson") VALUES ('unsettled', 'upload_create', 'recovery_required', '${OWNER}', '{}');
  INSERT INTO "UploadSession" (id, "ownerUserId", "originalName", "mimeType", "totalSizeBytes", "tmpPath", "conflictStrategy", status, "expiresAt", "storageMutationId") VALUES
    ('half-sent', '${OWNER}', 'a.bin', 'x', 5, '/tmp/a', 'fail', 'receiving', now() + interval '1 day', NULL),
    ('sent', '${OWNER}', 'b.bin', 'x', 5, '/tmp/b', 'fail', 'committing', now() + interval '1 day', NULL),
    ('in-journal', '${OWNER}', 'c.bin', 'x', 5, '/tmp/c', 'fail', 'committing', now() + interval '1 day', 'unsettled')`;

/** The usual second is too short for the worker on a busy computer. */
const soon = (check: () => unknown) => vi.waitFor(check, { timeout: 20_000 });

const storagePaths = getWorkerStoragePaths();
let root: string;
let stopping: AbortController;
let worker: Promise<void> | undefined;

const writeBackup = async (
  name: string,
  { appVersion = "1.0.0", files = FILES as Record<string, string> } = {},
) => {
  const folder = path.join(root, "disk", name);
  const lines: string[] = [];
  let sizeBytes = 0;
  for (const [key, bytes] of Object.entries(files)) {
    const file = path.join(folder, "library", key);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, bytes, { mode: 0o444 });
    sizeBytes += bytes.length;
    lines.push(
      JSON.stringify({
        key,
        checksum: createHash("sha256").update(bytes).digest("hex"),
        size: bytes.length,
      }),
    );
  }
  await mkdir(path.join(folder, `library/files/${OWNER}/Empty`), {
    recursive: true,
  });
  await writeFile(path.join(folder, "files.jsonl"), `${lines.join("\n")}\n`);
  await writeFile(path.join(folder, "database.dump"), DUMP);
  await writeFile(
    path.join(folder, "backup.json"),
    JSON.stringify({
      formatVersion: 1,
      finishedAt: new Date(),
      appVersion,
      fileCount: lines.length,
      sizeBytes,
      addedBytes: sizeBytes,
      checkedPart: 0,
      problems: [],
    }),
  );
  return folder;
};

const post = (route: string, body?: object) =>
  app.request(`http://localhost${route}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: body && JSON.stringify(body),
  });
const ask = (backup = "monday") =>
  post("/api/restore", { drive: "disk", backup });
const entry = async () =>
  (await app.request("http://localhost/api/views/entry")).json();

/** Resolves when the restore is done and someone can use this Staaash. */
const startWorker = () => {
  stopping = new AbortController();
  worker = waitForFirstUse({
    storagePaths,
    workerId: "restore-worker",
    signal: stopping.signal,
    lookEveryMs: 20,
  });
  worker.catch(() => undefined);
  return worker;
};
const stopWorker = async () => {
  stopping?.abort();
  await worker?.catch(() => undefined);
  worker = undefined;
};
const look = async () => {
  void startWorker();
  await soon(async () => expect((await entry()).found.isLooking).toBe(false));
  await stopWorker();
};

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "staaash-restore-"));
  await mkdir(path.join(root, "disk"));
  vi.stubEnv("BACKUP_ROOT", root);
  tool.fail = "";
  tool.during = async () => {};
  tool.migrations = await sql(
    `SELECT migration_name AS name FROM "_prisma_migrations" ORDER BY 1`,
  );
  await sql(
    `TRUNCATE "Instance", "User", "BackgroundJob", "BackupDrive", "WorkerInstance" CASCADE`,
  );
});

afterEach(async () => {
  await stopWorker();
  await sql(`DROP SCHEMA IF EXISTS staaash_restore CASCADE`);
  vi.unstubAllEnvs();
  for (const name of ["files", ".trash", "tmp"])
    await rm(getStoragePath(name), { recursive: true, force: true });
  await rm(root, { recursive: true, force: true });
});

it("fills an empty Staaash with a backup and opens it", async () => {
  await writeBackup("monday");
  await look();
  expect(await entry()).toMatchObject({
    state: "setup",
    found: {
      isLooking: false,
      drives: ["disk"],
      backups: [{ drive: "disk", name: "monday", fileCount: 3 }],
    },
  });

  expect((await ask()).status).toBe(200);
  expect(await entry()).toMatchObject({
    state: "restoring",
    restore: { step: "copying", canStop: true },
  });
  // Nothing else answers, and nobody can set up a second drive meanwhile.
  expect((await app.request("http://localhost/api/views/home")).status).toBe(
    503,
  );
  expect((await app.request("http://localhost/s/some-link/view")).status).toBe(
    503,
  );
  expect(
    (
      await post("/api/auth/setup", {
        instanceName: "New",
        email: "new@staaash.test",
        password: "a long password",
      })
    ).status,
  ).toBe(503);

  const startedAt = Date.now();
  await startWorker();
  // Above every change any desktop app has seen, also when this same backup was
  // put back before.
  const [instance] = await rows("Instance");
  expect(Number(instance!.changesStartAt)).toBeGreaterThanOrEqual(startedAt);

  for (const [key, bytes] of Object.entries(FILES)) {
    expect(await readFile(getStoragePath(key), "utf8")).toBe(bytes);
    // The copies in a backup are read-only. These are in use again.
    expect((await stat(getStoragePath(key))).mode & 0o200).toBe(0o200);
  }
  expect(await readdir(getStoragePath(`files/${OWNER}/Empty`))).toEqual([]);
  expect(await readdir(getStoragePath("tmp"))).not.toContain("restore");
  expect(await entry()).toMatchObject({
    state: "sign-in",
    instanceName: "Old drive",
  });
  expect((await rows("Session")).map(({ id }) => id)).toEqual(["laptop"]);
  expect(await rows("ZipArchive")).toEqual([]);
  // The bytes of an unfinished upload are not in a backup, so the client must
  // start again. One the journal owns stays for its recovery.
  expect((await rows("UploadSession")).map(({ id }) => id)).toEqual([
    "in-journal",
  ]);
  expect((await rows("BackgroundJob")).map(({ kind }) => kind)).toEqual([
    "restore.reconcile",
  ]);
});

it("restores from a drive that can only be read", async () => {
  await writeBackup("monday");
  const disk = path.join(root, "disk");
  await chmod(disk, 0o555);
  try {
    await look();
    expect((await entry()).found.backups).toHaveLength(1);
    expect((await ask()).status).toBe(200);
    await startWorker();
    expect((await entry()).state).toBe("sign-in");
  } finally {
    await chmod(disk, 0o755);
  }
});

it("answers a click that comes just after the restore ended", async () => {
  expect(await retryRestore()).toBeNull();
  expect(await cancelRestore()).toBe(false);
});

it("goes on where it stopped, also after the drive is unplugged", async () => {
  const folder = await writeBackup("monday");
  await look();
  await ask();
  tool.fail = "no space left";
  void startWorker();
  await soon(async () =>
    expect(await entry()).toMatchObject({
      // Anyone can read this, so not what the program said.
      restore: {
        step: "database",
        error: "Something went wrong. The log of the Staaash worker says what.",
      },
    }),
  );
  // Nothing is in its place yet.
  expect(await readdir(getStoragePath("."))).not.toContain("files");

  // The worker stops and starts again. What it had copied is not read again.
  await stopWorker();
  await rm(path.join(folder, "library", `files/${OWNER}/Trip/a.txt`));
  tool.fail = "";
  await startWorker();
  expect(
    await readFile(getStoragePath(`files/${OWNER}/Trip/a.txt`), "utf8"),
  ).toBe("first");
  expect((await entry()).state).toBe("sign-in");
});

it("does not open on an empty folder when the files disk goes away", async () => {
  const folder = await writeBackup("monday");
  await writeFile(
    path.join(folder, "database.dump"),
    `${DUMP};
    INSERT INTO "File" ("ownerUserId", "folderId", "originalName", "storageKey", "mimeType", "sizeBytes")
      SELECT '${OWNER}', id, 'a.txt', 'files/${OWNER}/Trip/a.txt', 'text/plain', 5 FROM "Folder"`,
  );
  await look();
  await ask();
  const filesRoot = getStoragePath(".");
  const realDisk = `${filesRoot}.real`;
  tool.during = async () => {
    await rename(filesRoot, realDisk);
    await mkdir(filesRoot);
  };
  void startWorker();
  await soon(async () => expect((await readRestore())?.error).toBeTruthy());
  await stopWorker();
  expect(await entry()).toMatchObject({
    state: "restoring",
    restore: { error: expect.stringContaining("is not connected") },
  });
  expect(await readdir(filesRoot)).not.toContain(".staaash");

  await rm(filesRoot, { recursive: true });
  await rename(realDisk, filesRoot);
  await startWorker();
  for (const [key, bytes] of Object.entries(FILES))
    expect(await readFile(getStoragePath(key), "utf8")).toBe(bytes);
  expect((await entry()).state).toBe("sign-in");
});

it("can be stopped, and leaves an empty Staaash behind", async () => {
  await writeBackup("monday");
  await look();
  await ask();
  tool.fail =
    "pg_restore: error: aborting because of server version mismatch\npg_restore: detail: server version: 20.1; pg_restore version: 19.0";
  void startWorker();
  await soon(async () =>
    expect((await readRestore())?.error).toBe(
      "This version of Staaash can't restore to PostgreSQL 20, only 18 and 19. Update Staaash.",
    ),
  );

  expect((await post("/api/restore/stop")).status).toBe(200);
  // The failed step had dropped the tables, so the migrations run again.
  await soon(async () => expect((await entry()).state).toBe("setup"));

  expect(await readdir(getStoragePath("tmp"))).not.toContain("restore");
  expect(await readdir(getStoragePath("."))).not.toContain("files");
});

it("brings back what it can from a damaged backup", async () => {
  const folder = await writeBackup("monday");
  const library = path.join(folder, "library");
  await rm(path.join(library, `files/${OWNER}/b.restoring`));
  await rm(path.join(library, `files/${OWNER}/Trip/a.txt`));
  await writeFile(path.join(library, `files/${OWNER}/Trip/a.txt`), "f1rst");
  await look();
  await ask();
  let seen: object | null = null;
  tool.during = async () => {
    seen = await readRestore();
  };
  await startWorker();
  expect(seen).toMatchObject({ damagedFiles: 1, missingFiles: 1 });
  expect(
    await readFile(getStoragePath(`files/${OWNER}/Trip/a.txt`), "utf8"),
  ).toBe("f1rst");
  expect((await entry()).state).toBe("sign-in");
});

it("never writes over files that are there already", async () => {
  await writeBackup("monday");
  await look();
  const old = getStoragePath(`files/${OWNER}/Trip/a.txt`);
  await mkdir(path.dirname(old), { recursive: true });
  await writeFile(old, "only copy");
  await ask();
  void startWorker();
  await soon(async () =>
    expect((await readRestore())?.error).toMatch(/empty folder/),
  );
  expect(await readFile(old, "utf8")).toBe("only copy");
});

it("never writes over a file that appears while the restore runs", async () => {
  await writeBackup("monday");
  await look();
  await ask();
  const added = getStoragePath(`files/${OWNER}/Trip/a.txt`);
  tool.during = async () => {
    await mkdir(path.dirname(added), { recursive: true });
    await writeFile(added, "only copy");
  };
  void startWorker();
  await soon(async () =>
    expect((await entry()).restore?.error).toMatch(/The log/),
  );
  expect(await readFile(added, "utf8")).toBe("only copy");
});

it("offers a backup whose version makes no sense, and restores one at a time", async () => {
  await writeBackup("monday", { appVersion: "not a version" });
  await writeBackup("tuesday");
  await look();
  expect((await entry()).found.backups).toContainEqual(
    expect.objectContaining({ name: "monday", appVersion: null }),
  );
  expect((await ask("monday")).status).toBe(200);
  // Twice is fine. Another one is not what is being put back.
  expect((await ask("monday")).status).toBe(200);
  expect((await ask("tuesday")).status).toBe(409);
});

it("refuses a drive in use, a newer backup, and one that is gone", async () => {
  await writeBackup("monday");
  await writeBackup("newer", { appVersion: "99.0.0" });
  await look();
  expect((await ask("newer")).status).toBe(409);
  expect((await ask("gone")).status).toBe(404);
  await createInstance();
  expect((await ask()).status).toBe(409);
  expect((await post("/api/restore/look")).status).toBe(409);
  expect((await post("/api/restore/stop")).status).toBe(409);
  expect(await readRestore()).toBeNull();
});
