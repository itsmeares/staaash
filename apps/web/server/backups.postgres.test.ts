import { createHash, randomUUID } from "node:crypto";
import {
  chmod,
  cp,
  link,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  readlink,
  rename,
  rm,
  stat,
  utimes,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  listBackupDrives,
  requestBackupCheck,
  requestBackupRun,
  saveSeenBackupDrive,
} from "@staaash/db/backups";
import { getPostgresPool } from "@staaash/db/client";
import {
  findFileCheck,
  registerWorkerInstance,
  requestFileCheck,
} from "@staaash/db/jobs";
import {
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  it,
  vi,
} from "vite-plus/test";

import { backUpToDrive } from "../../worker/src/backup/run.js";
import { listBackups } from "../../worker/src/backup/drives.js";
import { recoverStorageMutations } from "../../worker/src/handlers/storage-mutation-recovery.js";
import { schedulePeriodicJobs } from "../../worker/src/job-registry.js";
import { WorkerRunner } from "../../worker/src/runner.js";
import { getWorkerStoragePaths } from "../../worker/src/storage-maintenance.js";
import { createFilesService } from "./files/service";
import {
  createFolder,
  createInstance,
  createOwner,
  createStoredFile,
  insert,
  row,
  rows,
  sql,
} from "./plain-sql.test-helper";
import {
  getBackupsStatus,
  getBackupsView,
  saveBackupSettings,
  setBackupDrive,
} from "./admin/backups";
import { getStoragePath } from "./storage";

// The real worker, database and disks. Only pg_dump is replaced: this computer
// may not have it. The stand-in reads the frozen moment the way
// pg_dump does, so the test sees what a real dump would hold. The Docker tests
// run the real one.
const dump = vi.hoisted(() => ({
  before: async () => {},
  /** Runs once the database is frozen, before the last files are copied. */
  frozen: async (_folder: string) => {},
  fail: "",
}));

vi.mock("../../worker/src/process.js", () => ({
  runProcess: async (_tool: string, args: string[]) => {
    await dump.before();
    if (dump.fail) return { code: 1, stderr: dump.fail };
    const option = (name: string) =>
      args.find((arg) => arg.startsWith(`--${name}=`))!.split("=")[1]!;
    const client = await getPostgresPool().connect();
    try {
      await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ");
      await client.query(`SET TRANSACTION SNAPSHOT '${option("snapshot")}'`);
      const { rows: files } = await client.query(
        `SELECT "storageKey" FROM "File" ORDER BY 1`,
      );
      await writeFile(
        option("file"),
        JSON.stringify(files.map((file) => file.storageKey)),
      );
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
    return { code: 0, stderr: "" };
  },
}));

/** Runs after a drive's backups were listed. */
const listed = vi.hoisted(() => ({ then: async () => {} }));

/** Runs after it was worked out which backups to delete for room. */
const measured = vi.hoisted(() => ({ then: () => {} }));

/** Runs after the good copy for a repair was made. */
const copied = vi.hoisted(() => ({ then: async () => {} }));

// Far more free space than the 25 GB that has to stay, on any computer.
const space = vi.hoisted(() => ({ freeBytes: 0n }));
const GIGABYTE = 1024n ** 3n;

vi.mock("node:fs/promises", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs/promises")>();
  const statfs = async (folder: string, options?: { bigint: true }) =>
    folder.includes("staaash-backup-drives-")
      ? { bsize: 1n, bavail: space.freeBytes, blocks: 1000n * GIGABYTE }
      : real.statfs(folder, options);
  return { ...real, statfs };
});

vi.mock("../../worker/src/backup/drives.js", async (importOriginal) => {
  const original =
    await importOriginal<typeof import("../../worker/src/backup/drives.js")>();
  return {
    ...original,
    listBackups: async (drive: { name: string; folder: string }) => {
      const backups = await original.listBackups(drive);
      await listed.then();
      return backups;
    },
  };
});

/** How many frozen moments still have a change that slipped in before them. */
const slipped = vi.hoisted(() => ({ times: 0 }));

vi.mock("../../worker/src/backup/snapshot.js", async (importOriginal) => {
  const original =
    await importOriginal<
      typeof import("../../worker/src/backup/snapshot.js")
    >();
  return {
    ...original,
    withBackupSnapshot: ((work, signal) =>
      original.withBackupSnapshot(
        (snapshot) => work({ ...snapshot, isChanging: slipped.times-- > 0 }),
        signal,
      )) satisfies typeof original.withBackupSnapshot,
  };
});

vi.mock("../../worker/src/backup/contents.js", async (importOriginal) => {
  const original =
    await importOriginal<
      typeof import("../../worker/src/backup/contents.js")
    >();
  return {
    ...original,
    copyWithChecksum: (async (...args) => {
      const written = await original.copyWithChecksum(...args);
      await copied.then();
      return written;
    }) satisfies typeof original.copyWithChecksum,
    bytesOnlyIn: async (folders: string[]) => {
      const bytes = await original.bytesOnlyIn(folders);
      measured.then();
      return bytes;
    },
    folderMaker: () => {
      const maker = original.folderMaker();
      return {
        ...maker,
        make: async (folder: string) => {
          await dump.frozen(folder);
          await maker.make(folder);
        },
      };
    },
  };
});

const storagePaths = getWorkerStoragePaths();
const workerId = "backup-worker";
const runners = (["general", "backup"] as const).map(
  (lane) => new WorkerRunner({ workerId, storagePaths, lane }),
);
const runDueJobs = async () => {
  for (const runner of runners) await runner.drainDueJobs();
};

let root: string;
const folderOf = (name: string) => path.join(root, name);

const pick = async (...names: string[]) => {
  for (const name of names) await mkdir(folderOf(name), { recursive: true });
  await requestBackupCheck();
  await runDueJobs();
  await sql(
    `UPDATE "BackupDrive" SET enabled = true WHERE name = ANY($1::text[])`,
    [names],
  );
};

const backUp = async () => {
  await requestBackupRun();
  await runDueJobs();
};

const drive = async (name: string) =>
  (await listBackupDrives()).find((record) => record.name === name)!;

const finished = (name: string) =>
  listBackups({ name, folder: folderOf(name) });

const direct = (options: Partial<Parameters<typeof backUpToDrive>[0]> = {}) =>
  backUpToDrive({
    drive: { name: "disk", folder: folderOf("disk") },
    filesRoot: storagePaths.filesRoot,
    readKeep: async () => 7,
    timeZone: "UTC",
    appVersion: "2.3.0",
    signal: new AbortController().signal,
    ...options,
  });

beforeAll(async () => {
  await createInstance();
  await registerWorkerInstance({
    id: workerId,
    hostname: "test-host",
    pid: 1,
    version: "1.0.0",
  });
});

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "staaash-backup-drives-"));
  vi.stubEnv("BACKUP_ROOT", root);
  dump.before = async () => {};
  dump.frozen = async () => {};
  dump.fail = "";
  measured.then = () => {};
  copied.then = async () => {};
  space.freeBytes = 500n * GIGABYTE;
  await sql(
    `TRUNCATE "BackgroundJob", "BackupDrive", "SystemSettings", "StorageMutation", "User" CASCADE`,
  );
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

/** A change that has not finished. */
const addChange = (owner: { id: string }, status: string) =>
  insert("StorageMutation", {
    kind: "file_rename",
    status,
    ownerUserId: owner.id,
    requestHash: "x",
    intentJson: {},
  });

it("shows a backup that finished while the drive was being looked at", async () => {
  await pick("disk");
  await requestBackupCheck();
  await requestBackupRun();
  const { promise: isLooking, resolve: looked } = Promise.withResolvers<void>();
  listed.then = async () => {
    listed.then = async () => {};
    looked();
    // Long enough for the whole backup, if it did not wait for this look.
    await new Promise((resolve) => setTimeout(resolve, 1500));
  };
  const looking = runners[0]!.drainDueJobs();
  await isLooking;
  await Promise.all([looking, runners[1]!.drainDueJobs()]);

  expect(await finished("disk")).toHaveLength(1);
  const seen = await drive("disk");
  expect(seen.backupsJson).toHaveLength(1);
  expect(Number(seen.usedBytes)).toBeGreaterThan(0);
});

it("copies files, trash, versions and empty folders to every picked drive", async () => {
  const owner = await createOwner();
  const trip = await createFolder(owner, owner.rootId, "Trip");
  await createFolder(owner, trip.id, "Empty");
  await createStoredFile(owner, trip.id, "Trip/a.txt");
  const old = `versions/${owner.id}/old.txt`;
  const file = await createStoredFile(owner, owner.rootId, "b.txt");
  await mkdir(path.dirname(getStoragePath(old)), { recursive: true });
  await writeFile(getStoragePath(old), "older bytes");
  await insert("FileVersion", {
    fileId: file.id,
    ownerUserId: owner.id,
    storageKey: old,
    mimeType: "text/plain",
    sizeBytes: 11,
    contentChecksum:
      "5bb8c9a4eb0ce8dc0fc3e5a2be4bbbfc1ec1e63ed0f3f9d5ac6c1ca2b2d5f8f7",
    savedAt: new Date(),
  });

  await pick("one", "two");
  await backUp();

  for (const name of ["one", "two"]) {
    const [backup] = await finished(name);
    const library = path.join(backup!.folder, "library");
    expect(
      await readFile(
        path.join(library, `files/${owner.id}/Trip/a.txt`),
        "utf8",
      ),
    ).toBe("bytes of Trip/a.txt");
    expect(await readFile(path.join(library, old), "utf8")).toBe("older bytes");
    expect(
      (
        await stat(path.join(library, `files/${owner.id}/Trip/Empty`))
      ).isDirectory(),
    ).toBe(true);
    expect(backup!.fileCount).toBe(3);
    // The database copy holds password hashes.
    const copy = await stat(path.join(backup!.folder, "database.dump"));
    if (process.platform !== "win32") expect(copy.mode & 0o077).toBe(0);
    // Only finished backups and the drive's own mark are left.
    expect((await readdir(folderOf(name))).sort()).toEqual(
      [backup!.name, "staaash-backups.json"].sort(),
    );
    const record = await drive(name);
    expect(record).toMatchObject({ status: "ready", lastError: null });
    expect(record.backupsJson).toHaveLength(1);
    // Three files and what the stand-in dump holds.
    expect(Number(record.usedBytes)).toBeGreaterThan(20 + 18 + 11);
  }
});

it("stores an unchanged file once, also after a rename and a move", async () => {
  await mkdir(folderOf("disk"));
  const owner = await createOwner();
  const file = await createStoredFile(owner, owner.rootId, "before.txt");
  await direct();

  const moved = `files/${owner.id}/Sub/after.txt`;
  await mkdir(path.dirname(getStoragePath(moved)), { recursive: true });
  await rename(
    getStoragePath(`files/${owner.id}/before.txt`),
    getStoragePath(moved),
  );
  await sql(`UPDATE "File" SET "storageKey" = $1 WHERE id = $2`, [
    moved,
    file.id,
  ]);
  const [newest, oldest] = await direct();

  expect(newest!.addedBytes).toBe(0);
  const [a, b] = await Promise.all([
    lstat(path.join(newest!.folder, "library", moved)),
    lstat(path.join(oldest!.folder, "library", `files/${owner.id}/before.txt`)),
  ]);
  expect(a.ino).toBe(b.ino);
});

it("matches the files to the database when the drive changes meanwhile", async () => {
  await mkdir(folderOf("disk"));
  const owner = await createOwner();
  await createStoredFile(owner, owner.rootId, "first.txt");
  dump.before = async () => {
    await createStoredFile(owner, owner.rootId, "late.txt");
  };
  const [backup] = await direct();

  const inDatabase = JSON.parse(
    await readFile(path.join(backup!.folder, "database.dump"), "utf8"),
  );
  expect(inDatabase).toEqual([`files/${owner.id}/first.txt`]);
  expect(
    await readdir(path.join(backup!.folder, `library/files/${owner.id}`)),
  ).toEqual(["first.txt"]);
});

it.each([
  ["an unknown", "0".repeat(64)],
  ["no", null],
])(
  "takes a new moment when a file with %s checksum is replaced",
  async (_name, before) => {
    await mkdir(folderOf("disk"));
    const owner = await createOwner();
    const file = await createStoredFile(owner, owner.rootId, "a.txt");
    const key = `files/${owner.id}/a.txt`;
    // Not known by checksum, so it is copied after the database is frozen.
    await sql(`UPDATE "File" SET "contentChecksum" = $1 WHERE id = $2`, [
      before,
      file.id,
    ]);
    const checksum = createHash("sha256").update("new bytes").digest("hex");
    dump.frozen = async () => {
      dump.frozen = async () => {};
      await writeFile(getStoragePath(key), "new bytes");
      await sql(`UPDATE "File" SET "contentChecksum" = $1 WHERE id = $2`, [
        checksum,
        file.id,
      ]);
    };
    const [backup] = await direct();
    expect(backup!.problems).toEqual([]);
    expect(
      await readFile(path.join(backup!.folder, "library", key), "utf8"),
    ).toBe("new bytes");
  },
);

it("waits for a change that is halfway", async () => {
  await mkdir(folderOf("disk"));
  const owner = await createOwner();
  await createStoredFile(owner, owner.rootId, "a.txt");
  const change = await addChange(owner, "running");
  let settled = false;
  setTimeout(() => {
    settled = true;
    void sql(`UPDATE "StorageMutation" SET status = 'aborted' WHERE id = $1`, [
      change.id,
    ]);
  }, 700);

  await direct();
  expect(settled).toBe(true);
});

it("does not wait for a clean-up that keeps failing", async () => {
  await mkdir(folderOf("disk"));
  const owner = await createOwner();
  await createStoredFile(owner, owner.rootId, "a.txt");
  const change = await addChange(owner, "finalizing");
  await sql(
    `UPDATE "StorageMutation" SET "nextAttemptAt" = now() + interval '9 minutes' WHERE id = $1`,
    [change.id],
  );

  const [backup] = await direct();
  expect(backup!.problems).toEqual([]);
  await sql(`DELETE FROM "StorageMutation" WHERE id = $1`, [change.id]);
});

it("keeps the frozen content of a file that is replaced while an older clean-up waits", async () => {
  await mkdir(folderOf("disk"));
  const owner = await createOwner();
  const file = await createStoredFile(owner, owner.rootId, "a.txt");
  const key = `files/${owner.id}/a.txt`;
  const change = await addChange(owner, "finalizing");
  await sql(
    `UPDATE "StorageMutation" SET "metadataCommittedAt" = now(), "nextAttemptAt" = now() + interval '9 minutes' WHERE id = $1`,
    [change.id],
  );
  await insert("StorageMutationStep", {
    mutationId: change.id,
    ordinal: 0,
    action: "rename",
    sourceKey: `files/${owner.id}/before.txt`,
    targetKey: key,
  });
  dump.frozen = async () => {
    dump.frozen = async () => {};
    await writeFile(getStoragePath(key), "new bytes");
    await sql(`UPDATE "File" SET "contentChecksum" = $1 WHERE id = $2`, [
      createHash("sha256").update("new bytes").digest("hex"),
      file.id,
    ]);
  };

  const [backup] = await direct();
  expect(
    await readFile(path.join(backup!.folder, "library", key), "utf8"),
  ).toBe("bytes of a.txt");
  await sql(`DELETE FROM "StorageMutation" WHERE id = $1`, [change.id]);
});

it("takes a new moment when a change began just before the frozen one", async () => {
  await mkdir(folderOf("disk"));
  const owner = await createOwner();
  await createStoredFile(owner, owner.rootId, "a.txt");
  let moments = 0;
  dump.before = async () => {
    moments += 1;
  };
  slipped.times = 2;
  expect(await direct()).toHaveLength(1);
  // The two moments before were given up before the database was written out.
  expect(slipped.times).toBe(-1);
  expect(moments).toBe(1);
});

it("brings along the files of a change that waits for the owner", async () => {
  await mkdir(folderOf("disk"));
  const owner = await createOwner();
  const change = await addChange(owner, "recovery_required");
  const waiting = `tmp/quarantine-${change.id}/lost.txt`;
  await mkdir(path.dirname(getStoragePath(waiting)), { recursive: true });
  await writeFile(getStoragePath(waiting), "do not lose me");
  await insert("StorageMutationStep", {
    mutationId: change.id,
    ordinal: 0,
    action: "rename",
    sourceKey: path.posix.dirname(waiting),
    targetKey: `files/${owner.id}/lost`,
  });

  const [backup] = await direct();
  expect(
    await readFile(path.join(backup!.folder, "library", waiting), "utf8"),
  ).toBe("do not lose me");
});

it("brings back a change that stopped halfway, so it can still finish", async () => {
  await mkdir(folderOf("disk"));
  const owner = await createOwner();
  const file = await createStoredFile(owner, owner.rootId, "a.txt");
  const folder = await createFolder(owner, owner.rootId, "Trip");
  await createStoredFile(owner, folder.id, "Trip/photo.jpg");
  await createFolder(owner, folder.id, "Empty");
  await mkdir(getStoragePath(`files/${owner.id}/Trip/Empty`));
  // The drive holds every content already.
  await direct();

  // Both changes move their files, and then the database refuses them.
  await sql(`CREATE FUNCTION refuse_commit() RETURNS trigger LANGUAGE plpgsql
    AS $$ BEGIN RAISE EXCEPTION 'stopped halfway'; END $$`);
  await sql(`CREATE TRIGGER refuse_commit BEFORE UPDATE ON "StorageMutation"
    FOR EACH ROW WHEN (NEW."metadataCommittedAt" IS NOT NULL)
    EXECUTE FUNCTION refuse_commit()`);
  try {
    const files = createFilesService();
    const replaced = files.uploadFiles({
      ...owner.actor,
      folderId: owner.rootId,
      idempotencyKey: randomUUID(),
      items: [
        {
          clientKey: "a",
          originalName: "a.txt",
          conflictStrategy: "replace",
          file: new File(["new bytes"], "a.txt"),
        },
      ],
    });
    await expect(replaced).rejects.toThrow();
    const renamed = files.renameFolder({
      ...owner.actor,
      folderId: folder.id,
      name: "Journey",
    });
    await expect(renamed).rejects.toThrow();
  } finally {
    await sql(`DROP FUNCTION refuse_commit() CASCADE`);
  }
  const ofOwner = `"ownerUserId" = $1`;
  const changes = () => rows("StorageMutation", ofOwner, [owner.id]);
  expect((await changes()).map(({ status }) => status)).toEqual([
    "retrying",
    "retrying",
  ]);

  const [backup] = await direct();
  expect(backup!.problems).toEqual([]);

  // The database is still what the backup holds. The files come from it alone.
  for (const name of ["files", "versions"]) {
    const kept = getStoragePath(`${name}/${owner.id}`);
    await rm(kept, { recursive: true, force: true });
    await cp(path.join(backup!.folder, "library", name, owner.id), kept, {
      recursive: true,
    });
  }
  await sql(
    `UPDATE "StorageMutation" SET "nextAttemptAt" = now() WHERE ${ofOwner}`,
    [owner.id],
  );
  await recoverStorageMutations({ storagePaths });

  expect((await changes()).map(({ status }) => status)).toEqual([
    "succeeded",
    "succeeded",
  ]);
  const read = (key: unknown) => readFile(getStoragePath(String(key)));
  const saved = await rows("File", `${ofOwner} ORDER BY "storageKey"`, [
    owner.id,
  ]);
  expect(saved.map(({ storageKey }) => storageKey)).toEqual([
    `files/${owner.id}/Journey/photo.jpg`,
    `files/${owner.id}/a.txt`,
  ]);
  const versions = await rows("FileVersion", `"fileId" = $1`, [file.id]);
  expect(versions).toHaveLength(1);
  for (const { storageKey, contentChecksum } of [...saved, ...versions])
    expect(
      createHash("sha256")
        .update(await read(storageKey))
        .digest("hex"),
    ).toBe(contentChecksum);
  expect(String(await read(`files/${owner.id}/a.txt`))).toBe("new bytes");
  expect(await readdir(getStoragePath(`files/${owner.id}/Journey`))).toEqual([
    "Empty",
    "photo.jpg",
  ]);
});

it("takes a new moment when such a change is tried again meanwhile", async () => {
  await mkdir(folderOf("disk"));
  const owner = await createOwner();
  const change = await addChange(owner, "retrying");
  const source = `tmp/waiting-${change.id}`;
  const target = `files/${owner.id}/moved.txt`;
  await insert("StorageMutationStep", {
    mutationId: change.id,
    ordinal: 0,
    action: "rename",
    sourceKey: source,
    targetKey: target,
  });
  await mkdir(path.dirname(getStoragePath(target)), { recursive: true });
  await mkdir(path.dirname(getStoragePath(source)), { recursive: true });
  await writeFile(getStoragePath(source), "do not lose me");
  // The first look finds it at neither path, as when it moves from one that is
  // looked at late to one that was looked at early.
  const between = `${getStoragePath(source)}-between`;
  let moment = 0;
  dump.frozen = async (folder) => {
    if (path.basename(folder) !== "library") return;
    moment += 1;
    if (moment === 1) {
      await rename(getStoragePath(source), between);
      await sql(
        `UPDATE "StorageMutation" SET "leaseToken" = "leaseToken" + 1 WHERE id = $1`,
        [change.id],
      );
    } else await rename(between, getStoragePath(target));
  };

  const [backup] = await direct();
  expect(moment).toBe(2);
  expect(
    await readFile(path.join(backup!.folder, "library", target), "utf8"),
  ).toBe("do not lose me");
});

it("takes a new moment while a file is on its way to a new name", async () => {
  await mkdir(folderOf("disk"));
  const owner = await createOwner();
  const file = await createStoredFile(owner, owner.rootId, "old.txt");
  // Not known by checksum, so it is copied after the database is frozen.
  await sql(`UPDATE "File" SET "contentChecksum" = NULL WHERE id = $1`, [
    file.id,
  ]);
  const [source, target] = ["old.txt", "new.txt"].map(
    (name) => `files/${owner.id}/${name}`,
  ) as [string, string];
  dump.frozen = async () => {
    dump.frozen = async () => {};
    const change = await addChange(owner, "running");
    await insert("StorageMutationStep", {
      mutationId: change.id,
      ordinal: 0,
      action: "rename",
      sourceKey: source,
      targetKey: target,
    });
    await rename(getStoragePath(source), getStoragePath(target));
    setTimeout(() => {
      void sql(
        `WITH done AS (UPDATE "StorageMutation" SET status = 'succeeded' WHERE id = $1)
         UPDATE "File" SET "storageKey" = $2 WHERE id = $3`,
        [change.id, target, file.id],
      );
    }, 500);
  };

  const [backup] = await direct();
  expect(backup!.problems).toEqual([]);
  expect(
    await readFile(path.join(backup!.folder, "library", target), "utf8"),
  ).toBe("bytes of old.txt");
});

it("publishes and deletes nothing once it is stopped", async () => {
  await mkdir(folderOf("disk"));
  await createOwner();
  await direct();
  const stop = new AbortController();
  dump.before = async () => stop.abort(new Error("stopped"));
  await expect(
    direct({
      signal: stop.signal,
      readKeep: async () => 1,
    }),
  ).rejects.toThrow("stopped");
  expect(await finished("disk")).toHaveLength(1);
});

it("keeps the newest backups and deletes the oldest", async () => {
  await mkdir(folderOf("disk"));
  await createOwner();
  const keepTwo = { readKeep: async () => 2 };
  await direct(keepTwo);
  const [oldest] = await finished("disk");
  await direct(keepTwo);
  const [second] = await finished("disk");
  await direct(keepTwo);
  const names = (await finished("disk")).map(({ name }) => name);
  expect(names).toHaveLength(2);
  expect(names[1]).toBe(second!.name);
  expect(names).not.toContain(oldest!.name);
});

it("follows what the owner changes while it runs", async () => {
  await pick("disk", "usb");
  await sql(
    `INSERT INTO "SystemSettings" (id, "backupKeep") VALUES ('singleton', 1)`,
  );
  await backUp();

  // While the first drive is filled: keep more, and leave the other drive out.
  dump.before = async () => {
    await sql(`UPDATE "SystemSettings" SET "backupKeep" = 7`);
    await sql(`UPDATE "BackupDrive" SET enabled = false WHERE name = 'usb'`);
  };
  const [untouched] = await finished("usb");
  await backUp();
  expect(await finished("disk")).toHaveLength(2);
  expect((await finished("usb")).map(({ name }) => name)).toEqual([
    untouched!.name,
  ]);
});

it("throws a failed backup away before it asks for room", async () => {
  await mkdir(folderOf("disk"));
  await createOwner();
  dump.fail = "no space left";
  await expect(direct()).rejects.toThrow("no space left");
  // Its half-written database is what fills the drive.
  space.freeBytes = GIGABYTE;
  await expect(direct()).rejects.toThrow("too full");
  expect(await readdir(folderOf("disk"))).not.toContain(".unfinished");
});

it("goes on from a stopped backup and copies nothing twice", async () => {
  await mkdir(folderOf("disk"));
  const owner = await createOwner();
  for (const name of ["a.txt", "b.txt", "c.txt"])
    await createStoredFile(owner, owner.rootId, name);
  dump.fail = "no space left";
  await expect(direct()).rejects.toThrow("no space left");
  expect(await finished("disk")).toEqual([]);

  dump.fail = "";
  // Gone from the drive, so only what the first try copied can be used.
  for (const name of ["a.txt", "b.txt", "c.txt"])
    await rm(getStoragePath(`files/${owner.id}/${name}`));
  const [backup] = await direct();
  expect(backup).toMatchObject({ fileCount: 3, problems: [] });
  expect(await readdir(folderOf("disk"))).not.toContain(".incoming");
});

it("never writes to the empty folder an unplugged drive leaves behind", async () => {
  const owner = await createOwner();
  await createStoredFile(owner, owner.rootId, "a.txt");
  await pick("usb");
  await backUp();
  await rename(folderOf("usb"), folderOf("away"));
  await mkdir(folderOf("usb"));
  await sql(`DELETE FROM "BackgroundJob"`);
  await backUp();

  expect(await readdir(folderOf("usb"))).toEqual([]);
  const record = await drive("usb");
  expect(record.status).toBe("missing");
  expect(record.lastError).toContain("Plug it in");
  // What it holds is still known.
  expect(record.backupsJson).toHaveLength(1);
});

it("marks a drive when it is picked, not at the first backup", async () => {
  const owner = await createOwner();
  await createStoredFile(owner, owner.rootId, "a.txt");
  await pick("usb");
  await requestBackupCheck();
  await runDueJobs();
  expect((await drive("usb")).driveId).not.toBeNull();
  await rename(folderOf("usb"), folderOf("away"));
  await mkdir(folderOf("usb"));
  await backUp();
  expect(await readdir(folderOf("usb"))).toEqual([]);
});

it("deletes old backups on the next try when that failed", async () => {
  const owner = await createOwner();
  await createStoredFile(owner, owner.rootId, "a.txt");
  await pick("disk");
  await backUp();
  // What a run leaves when it finished its copy and then failed.
  await sql(`UPDATE "BackupDrive" SET "lastError" = 'The drive is full.'`);
  await sql(
    `UPDATE "BackgroundJob" SET status = 'queued', "runAt" = now() WHERE kind = 'backup.run'`,
  );
  await runDueJobs();
  expect((await drive("disk")).lastError).toBeNull();
});

it("looks at the other drives when one has a damaged backup", async () => {
  const owner = await createOwner();
  await createStoredFile(owner, owner.rootId, "a.txt");
  await pick("a-bad", "b-good");
  await backUp();
  const [backup] = await finished("a-bad");
  await rm(path.join(backup!.folder, "files.jsonl"));
  await sql(`UPDATE "BackupDrive" SET "usedBytes" = NULL, status = 'missing'`);
  await requestBackupCheck();
  await runDueJobs();
  expect((await drive("a-bad")).status).toBe("unreadable");
  expect((await drive("b-good")).status).toBe("ready");
});

it("still backs up to the other drives when one is missing", async () => {
  const owner = await createOwner();
  await createStoredFile(owner, owner.rootId, "a.txt");
  await pick("a-gone", "b-here");
  await saveSeenBackupDrive({
    name: "a-gone",
    status: "ready",
    driveId: "another-drive",
  });
  await backUp();

  expect(await finished("b-here")).toHaveLength(1);
  expect((await drive("b-here")).lastError).toBeNull();
  expect((await drive("a-gone")).lastError).not.toBeNull();
});

it("deletes the oldest backups for room, and none when that is not enough", async () => {
  await mkdir(folderOf("disk"));
  const owner = await createOwner();
  const big = async (name: string) => {
    const file = await createStoredFile(owner, owner.rootId, name);
    await writeFile(
      getStoragePath(`files/${owner.id}/${name}`),
      Buffer.alloc(1024 * 1024, name),
    );
    await sql(
      `UPDATE "File" SET "contentChecksum" = NULL, "sizeBytes" = 1048576 WHERE id = $1`,
      [file.id],
    );
    return file;
  };
  const first = await big("one.bin");
  await direct();
  await sql(`DELETE FROM "File" WHERE id = $1`, [first.id]);
  await big("two.bin");
  await direct();
  await sql(`DELETE FROM "File"`);
  await big("three.bin");

  space.freeBytes = GIGABYTE;
  await expect(direct()).rejects.toThrow("too full");
  expect(await finished("disk")).toHaveLength(2);

  // Half a megabyte short: deleting the first backup is enough.
  space.freeBytes = 25n * GIGABYTE + 512n * 1024n;
  const stop = new AbortController();
  measured.then = () => stop.abort(new Error("stopped"));
  await expect(direct({ signal: stop.signal })).rejects.toThrow("stopped");
  expect(await finished("disk")).toHaveLength(2);

  measured.then = () => {};
  await direct();
  const left = await finished("disk");
  expect(left).toHaveLength(2);
  expect(
    await readdir(path.join(left[1]!.folder, `library/files/${owner.id}`)),
  ).toEqual(["two.bin"]);
});

it("keeps the only backup when the next one doesn't fit or fails", async () => {
  await mkdir(folderOf("disk"));
  const owner = await createOwner();
  const file = await createStoredFile(owner, owner.rootId, "one.bin");
  const key = getStoragePath(`files/${owner.id}/one.bin`);
  await writeFile(key, Buffer.alloc(1024 * 1024, 1));
  await sql(
    `UPDATE "File" SET "contentChecksum" = NULL, "sizeBytes" = 1048576 WHERE id = $1`,
    [file.id],
  );
  const [only] = await direct();
  await writeFile(key, Buffer.alloc(1024 * 1024, 2));

  // Deleting the only backup would make just enough room.
  space.freeBytes = 25n * GIGABYTE + 512n * 1024n;
  await expect(direct()).rejects.toThrow("too full");
  space.freeBytes = 500n * GIGABYTE;
  dump.fail = "the drive broke";
  await expect(direct({ readKeep: async () => 1 })).rejects.toThrow(
    "the drive broke",
  );

  expect((await finished("disk")).map(({ name }) => name)).toEqual([
    only!.name,
  ]);
});

it("fails instead of leaving out a file the disk gives an error for", async () => {
  await mkdir(folderOf("disk"));
  const owner = await createOwner();
  await createStoredFile(owner, owner.rootId, "good.txt");
  const trip = await createFolder(owner, owner.rootId, "Trip");
  await createStoredFile(owner, trip.id, "Trip/a.txt");
  // Any error but "not there": here the folder of the file is no folder.
  const folder = getStoragePath(`files/${owner.id}/Trip`);
  await rm(folder, { recursive: true });
  await writeFile(folder, "not a folder");

  await expect(direct()).rejects.toThrow("ENOTDIR");

  expect(await finished("disk")).toEqual([]);
});

it("copies a file again when its copy on the drive went bad", async () => {
  await mkdir(folderOf("disk"));
  const owner = await createOwner();
  await createStoredFile(owner, owner.rootId, "a.txt");
  const [first] = await direct();
  const copy = path.join(first!.folder, `library/files/${owner.id}/a.txt`);
  // Windows cannot flush a read-only file, so copies there can be written to.
  if (process.platform !== "win32")
    await expect(writeFile(copy, "no")).rejects.toThrow("EACCES");
  await chmod(copy, 0o600);
  await writeFile(copy, "BYTES of a.txt");

  // Each run reads one part of the copies. All parts, all copies.
  for (let round = 0; round < 28; round += 1)
    await direct({
      readKeep: async () => 400,
    });
  const [newest] = await finished("disk");
  expect(
    await readFile(
      path.join(newest!.folder, `library/files/${owner.id}/a.txt`),
      "utf8",
    ),
  ).toBe("bytes of a.txt");
});

it("says which files were already missing or damaged on the drive", async () => {
  await mkdir(folderOf("disk"));
  const owner = await createOwner();
  await createStoredFile(owner, owner.rootId, "gone.txt");
  await rm(getStoragePath(`files/${owner.id}/gone.txt`));
  await createStoredFile(owner, owner.rootId, "bad.txt");
  await writeFile(getStoragePath(`files/${owner.id}/bad.txt`), "changed");

  const [backup] = await direct();
  expect(backup!.problems.sort()).toEqual([
    `Damaged on your drive: files/${owner.id}/bad.txt`,
    `Missing on your drive: files/${owner.id}/gone.txt`,
  ]);
  expect(
    await readFile(
      path.join(backup!.folder, `library/files/${owner.id}/bad.txt`),
      "utf8",
    ),
  ).toBe("changed");

  // The drive never had the good one, and still notices that it is back.
  await writeFile(
    getStoragePath(`files/${owner.id}/bad.txt`),
    "bytes of bad.txt",
  );
  await rm(getStoragePath(`files/${owner.id}/gone.txt`), { force: true });
  expect((await direct())[0]!.problems).toEqual([
    `Missing on your drive: files/${owner.id}/gone.txt`,
  ]);
  expect(await rows("File", `"storageDamagedAt" IS NOT NULL`)).toEqual([]);
});

it("finds a file that went bad after it was backed up, and one put right", async () => {
  await mkdir(folderOf("disk"));
  const owner = await createOwner();
  const bad = await createStoredFile(owner, owner.rootId, "bad.txt");
  const file = getStoragePath(`files/${owner.id}/bad.txt`);
  const damagedAt = async () => (await row("File", bad.id))!.storageDamagedAt;
  await direct();
  await writeFile(file, "BYTES of bad.txt");

  // Each run reads one part of the files. All parts, all files.
  const problems = new Set<string>();
  for (let round = 0; round < 28; round += 1)
    for (const problem of (await direct())[0]!.problems) problems.add(problem);
  expect([...problems]).toEqual([
    `Damaged on your drive: files/${owner.id}/bad.txt`,
  ]);
  expect(await damagedAt()).not.toBeNull();
  // The drive still has the good one.
  const [newest] = await finished("disk");
  expect(
    await readFile(
      path.join(newest!.folder, `library/files/${owner.id}/bad.txt`),
      "utf8",
    ),
  ).toBe("bytes of bad.txt");

  await writeFile(file, "bytes of bad.txt");
  expect((await direct())[0]!.problems).toEqual([]);
  expect(await damagedAt()).toBeNull();
});

/** Bytes that go bad on the disk leave the file's size and date alone. */
const rot = async (file: string, bytes: string) => {
  const { atime, mtime } = await stat(file);
  await writeFile(file, bytes);
  await utimes(file, atime, mtime);
};

const versionsOf = async (fileId: string) =>
  Promise.all(
    (await rows("FileVersion", `"fileId" = '${fileId}'`)).map((version) =>
      readFile(getStoragePath(version.storageKey as string), "utf8"),
    ),
  );

it("repairs a file that went bad on the disk from the backup", async () => {
  await mkdir(folderOf("disk"));
  const owner = await createOwner();
  const bad = await createStoredFile(owner, owner.rootId, "bad.txt");
  const file = getStoragePath(`files/${owner.id}/bad.txt`);
  await direct();
  const { mtimeMs } = await stat(file);
  const before = (await row("File", bad.id))!;
  await rot(file, "BYTES of bad.txt");

  const problems = new Set<string>();
  for (let round = 0; round < 28; round += 1)
    for (const problem of (await direct())[0]!.problems) problems.add(problem);

  expect([...problems]).toEqual([
    `Damaged on your drive, repaired from the backup: files/${owner.id}/bad.txt`,
  ]);
  expect(await readFile(file, "utf8")).toBe("bytes of bad.txt");
  expect(Math.abs((await stat(file)).mtimeMs - mtimeMs)).toBeLessThan(2);
  const after = (await row("File", bad.id))!;
  expect(after.storageDamagedAt).toBeNull();
  expect(after.modifiedAt).toEqual(before.modifiedAt);
  expect(after.contentChecksum).toBe(before.contentChecksum);
  expect(await versionsOf(bad.id)).toEqual(["BYTES of bad.txt"]);
  // Nothing of the repair is left behind.
  expect(await rows("StorageMutation", "status <> 'succeeded'")).toEqual([]);
});

const check = async (fileId: string) => {
  await requestFileCheck(fileId);
  expect(await findFileCheck(fileId)).toBe("checking");
  await runDueJobs();
  return findFileCheck(fileId);
};

it("checks a damaged file again, and repairs it from a backup when asked", async () => {
  await mkdir(folderOf("disk"));
  const owner = await createOwner();
  const bad = await createStoredFile(owner, owner.rootId, "bad.txt");
  const file = getStoragePath(`files/${owner.id}/bad.txt`);
  const isMarked = async () =>
    (await row("File", bad.id))!.storageDamagedAt !== null;
  // Another program saved over it, so no backup repairs it by itself.
  await writeFile(file, "edited");
  expect(await check(bad.id)).toBe("damaged");
  expect(await isMarked()).toBe(true);

  await writeFile(file, "bytes of bad.txt");
  expect(await check(bad.id)).toBe("intact");
  expect(await isMarked()).toBe(false);

  await direct();
  await writeFile(file, "edited");
  expect(await check(bad.id)).toBe("repaired");
  expect(await isMarked()).toBe(false);
  expect(await readFile(file, "utf8")).toBe("bytes of bad.txt");
  expect(await versionsOf(bad.id)).toEqual(["edited"]);
});

it("does not repair a file with a copy that went bad too", async () => {
  await mkdir(folderOf("disk"));
  const owner = await createOwner();
  const bad = await createStoredFile(owner, owner.rootId, "bad.txt");
  const file = getStoragePath(`files/${owner.id}/bad.txt`);
  const [backup] = await direct();
  const copy = path.join(backup!.folder, `library/files/${owner.id}/bad.txt`);
  await chmod(copy, 0o600);
  await rot(copy, "BYTES of bad.txt");
  await rot(file, "bytes of BAD.txt");
  expect(await check(bad.id)).toBe("damaged");
  expect(await readFile(file, "utf8")).toBe("bytes of BAD.txt");
  expect(await versionsOf(bad.id)).toEqual([]);
  expect(await rows("StorageMutation", "status <> 'succeeded'")).toEqual([]);
});

it("leaves a file alone that is saved while its repair is made", async () => {
  await mkdir(folderOf("disk"));
  const owner = await createOwner();
  const bad = await createStoredFile(owner, owner.rootId, "bad.txt");
  const file = getStoragePath(`files/${owner.id}/bad.txt`);
  await direct();
  await rot(file, "BYTES of bad.txt");
  copied.then = () => writeFile(file, "saved just now");
  expect(await check(bad.id)).toBe("damaged");
  expect(await readFile(file, "utf8")).toBe("saved just now");
  expect(await versionsOf(bad.id)).toEqual([]);
});

it("finishes a backup when a file it already holds can't be read", async () => {
  await mkdir(folderOf("disk"));
  const owner = await createOwner();
  const bad = await createStoredFile(owner, owner.rootId, "bad.txt");
  const file = getStoragePath(`files/${owner.id}/bad.txt`);
  await direct();
  await rm(file);
  await mkdir(file);
  await sql(`UPDATE "File" SET "storageDamagedAt" = now() WHERE id = $1`, [
    bad.id,
  ]);
  const [backup] = await direct();
  expect(backup!.problems).toEqual([
    `Can't be read on your drive: files/${owner.id}/bad.txt`,
  ]);
  expect(
    await readFile(
      path.join(backup!.folder, `library/files/${owner.id}/bad.txt`),
      "utf8",
    ),
  ).toBe("bytes of bad.txt");
});

it("plans the next backup only once a drive is picked", async () => {
  await mkdir(folderOf("disk"));
  await schedulePeriodicJobs();
  expect(await rows("BackgroundJob", "kind = 'backup.run'")).toEqual([]);
  await pick("disk");
  await schedulePeriodicJobs();
  await schedulePeriodicJobs();
  expect(await rows("BackgroundJob", "kind = 'backup.run'")).toHaveLength(1);
});

it("keeps the plan while another drive stays on", async () => {
  await pick("disk", "usb");
  await schedulePeriodicJobs();
  const planned = (await getBackupsView()).nextRunAt;
  expect(planned).not.toBeNull();
  await setBackupDrive("usb", false);
  expect((await getBackupsView()).nextRunAt).toEqual(planned);
  await setBackupDrive("disk", false);
  expect((await getBackupsView()).nextRunAt).toBeNull();
});

it("plans again when a plan does not fit the schedule any more", async () => {
  await pick("disk");
  await schedulePeriodicJobs();
  await sql(
    `UPDATE "BackgroundJob" SET "runAt" = "runAt" + interval '1 hour' WHERE kind = 'backup.run'`,
  );
  await schedulePeriodicJobs();
  const [planned, ...others] = await rows(
    "BackgroundJob",
    "kind = 'backup.run'",
  );
  expect(others).toEqual([]);
  expect(planned!.runAt).toContain("T03:00");
});

it("never names a Locked file in what the owner reads", async () => {
  await mkdir(folderOf("disk"));
  const owner = await createOwner();
  const locked = await createFolder(owner, owner.rootId, ".staaash-locked");
  await sql(`UPDATE "Folder" SET "isLockedRoot" = true WHERE id = $1`, [
    locked.id,
  ]);
  await createStoredFile(owner, locked.id, ".staaash-locked/Tax return.pdf");
  await rm(getStoragePath(`files/${owner.id}/.staaash-locked/Tax return.pdf`));
  const [backup] = await direct();
  expect(backup!.problems).toEqual(["Missing on your drive: Locked item"]);
});

it("never names a file when a backup stops", async () => {
  const owner = await createOwner();
  await createStoredFile(owner, owner.rootId, "Tax return.pdf");
  await pick("disk");
  const key = getStoragePath(`files/${owner.id}/Tax return.pdf`);
  dump.frozen = async () => {
    throw Object.assign(
      new Error(`ENAMETOOLONG: name too long, open '${key}'`),
      {
        code: "ENAMETOOLONG",
        path: path.join(folderOf("disk"), "Tax return.pdf"),
      },
    );
  };
  await backUp();
  expect((await drive("disk")).lastError).toBe(
    "The drive refused a file (ENAMETOOLONG).",
  );
});

it("says which backup is damaged, and not what is in it", async () => {
  await createOwner();
  await pick("disk");
  await backUp();
  const [backup] = await finished("disk");
  await writeFile(
    path.join(backup!.folder, "files.jsonl"),
    // Long enough that it is not read in one go.
    'Tax return.pdf","checksum":\n'.repeat(10_000),
  );
  await backUp();
  expect((await drive("disk")).lastError).toBe(
    `The list of files in the backup ${backup!.name} is damaged. Move that folder off the drive, then back up again.`,
  );
  // Nothing holds it open, or Windows would not let it be moved.
  if (process.platform === "linux")
    await vi.waitFor(async () => {
      const open = await Promise.all(
        (await readdir("/proc/self/fd")).map((fd) =>
          readlink(`/proc/self/fd/${fd}`).catch(() => ""),
        ),
      );
      expect(open.filter((file) => file.startsWith(root))).toEqual([]);
    });
});

it("never takes a file from outside of the last backup", async () => {
  await createOwner();
  await pick("disk");
  await backUp();
  const [backup] = await finished("disk");
  const list = path.join(backup!.folder, "files.jsonl");
  const file = { key: "../../private.txt", checksum: "a".repeat(64), size: 1 };
  await writeFile(list, `${JSON.stringify(file)}\n`);
  await backUp();
  expect((await drive("disk")).lastError).toMatch(
    /list of files .* is damaged/,
  );
  expect(await finished("disk")).toHaveLength(1);
});

it("keeps a backup that was started while the worker planned its jobs", async () => {
  await createOwner();
  await pick("disk");
  const before = new Date(Date.now() - 5_000);
  await requestBackupRun();
  await schedulePeriodicJobs(before);
  await runDueJobs();
  expect(await finished("disk")).toHaveLength(1);
});

it("does not offer a drive that cannot give one file two names", async () => {
  await mkdir(folderOf("disk"));
  // Proof that the check itself passes on a normal disk.
  await writeFile(folderOf("probe"), "");
  await link(folderOf("probe"), folderOf("probe-2"));
  await requestBackupCheck();
  await runDueJobs();
  expect(await drive("disk")).toMatchObject({
    status: "ready",
    enabled: false,
    sameDisk: true,
  });
  expect(await readdir(folderOf("disk"))).toEqual([]);
});

it("copies a file again when someone took it out of the backup folder", async () => {
  await mkdir(folderOf("disk"));
  const owner = await createOwner();
  await createStoredFile(owner, owner.rootId, "a.txt");
  const [first] = await direct();
  await rm(path.join(first!.folder, `library/files/${owner.id}/a.txt`));

  const [backup] = await direct();
  expect(
    await readdir(path.join(backup!.folder, `library/files/${owner.id}`)),
  ).toEqual(["a.txt"]);
  expect(backup!.problems).toEqual([]);
});

it("stores a file without a known checksum once too", async () => {
  await mkdir(folderOf("disk"));
  const owner = await createOwner();
  await createStoredFile(owner, owner.rootId, "a.txt");
  await sql(`UPDATE "File" SET "contentChecksum" = NULL`);
  await direct();
  const [backup] = await direct();
  expect(backup!.addedBytes).toBe(0);
});

it("tries only the drives that failed again", async () => {
  const owner = await createOwner();
  await createStoredFile(owner, owner.rootId, "a.txt");
  await pick("good", "later");
  await rename(folderOf("later"), folderOf("away"));
  await backUp();
  expect(await finished("good")).toHaveLength(1);

  await rename(folderOf("away"), folderOf("later"));
  await sql(
    `UPDATE "BackgroundJob" SET "runAt" = now() WHERE kind = 'backup.run' AND status = 'queued'`,
  );
  await runDueJobs();
  expect(await finished("good")).toHaveLength(1);
  expect(await finished("later")).toHaveLength(1);
  expect((await drive("later")).lastError).toBeNull();
});

it("shows the owner the drives, the next backup and what failed", async () => {
  const owner = await createOwner();
  await createStoredFile(owner, owner.rootId, "a.txt");
  await mkdir(folderOf("disk"));
  await requestBackupCheck();
  await runDueJobs();
  expect(await getBackupsStatus()).toBeNull();
  expect(await getBackupsView()).toMatchObject({
    nextRunAt: null,
    run: undefined,
    drives: [{ name: "disk", enabled: false, neededBytes: 14n, backups: [] }],
  });

  await setBackupDrive("disk", true);
  await schedulePeriodicJobs();
  const planned = (await getBackupsView()).nextRunAt;
  expect(planned).not.toBeNull();

  // How many to keep has no say in when. A backup that is due stays.
  await saveBackupSettings({ keep: 5 });
  expect((await getBackupsView()).nextRunAt).toEqual(planned);

  // A new time replaces the plan that was already made.
  await saveBackupSettings({
    weekdays: [1, 4],
    runTime: "12:34",
    keep: 1,
  });
  expect((await getBackupsView()).nextRunAt).toBeNull();
  await schedulePeriodicJobs();
  const replanned = (await getBackupsView()).nextRunAt!;
  expect(replanned.toISOString()).toContain("T12:34");
  expect([1, 4]).toContain(replanned.getUTCDay());

  // A page left open sends only its own change, never an older "keep".
  await saveBackupSettings({ runTime: "12:35" });
  expect((await getBackupsView()).settings).toMatchObject({
    weekdays: [1, 4],
    runTime: "12:35",
    keep: 1,
  });

  await backUp();
  await backUp();
  const [disk] = (await getBackupsView()).drives;
  // Only the newest stays.
  expect(disk!.backups).toHaveLength(1);
  expect(await getBackupsStatus()).toMatchObject({
    failing: [],
    lastFinishedAt: disk!.backups[0]!.finishedAt,
  });

  dump.fail = "no space left";
  await backUp();
  expect((await getBackupsStatus())!.failing).toEqual([
    { name: "disk", reason: "pg_dump failed: no space left" },
  ]);

  dump.fail =
    "pg_dump: error: aborting because of server version mismatch\npg_dump: detail: server version: 20.1 (Debian 20.1-1.pgdg13+1); pg_dump version: 19.0";
  await backUp();
  expect((await getBackupsStatus())!.failing).toEqual([
    {
      name: "disk",
      reason:
        "This version of Staaash can't back up PostgreSQL 20, only 18 and 19. Update Staaash.",
    },
  ]);
});

it("does not turn on a drive the first backup cannot fit on", async () => {
  const owner = await createOwner();
  await createStoredFile(owner, owner.rootId, "a.txt");
  space.freeBytes = 25n * GIGABYTE;
  await mkdir(folderOf("small"));
  await requestBackupCheck();
  await runDueJobs();
  await expect(setBackupDrive("small", true)).rejects.toThrow("doesn't fit");
  expect((await drive("small")).enabled).toBe(false);
});
