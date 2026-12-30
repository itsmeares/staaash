import {
  mkdir,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import path from "node:path";

import { claimFilesFolder, isFilesFolderThere } from "@staaash/db/files-folder";
import { requestBackupRun } from "@staaash/db/backups";
import { registerWorkerInstance } from "@staaash/db/jobs";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { WorkerRunner } from "../../worker/src/runner.js";
import { getWorkerStoragePaths } from "../../worker/src/storage-maintenance.js";
import { markContentMissing } from "./files/content-missing";
import { app } from "./http/app";
import {
  createInstance,
  createOwner,
  createStoredFile,
  insert,
  row,
  rows,
  sql,
} from "./plain-sql.test-helper";
import { getStorageRoot } from "./storage";
import { prepareStaging } from "./uploads";

const root = getStorageRoot();
const realDisk = `${root}.real`;
const mark = path.join(root, ".staaash");

/** What a disk that is not mounted leaves behind: an empty folder. */
const unmount = async () => {
  await rename(root, realDisk);
  await mkdir(root);
};
const mount = async () => {
  await rm(root, { recursive: true });
  await rename(realDisk, root);
};
const knownId = async () => (await row("Instance", "singleton"))!.filesFolderId;
const isThere = () => isFilesFolderThere(root);

let owner: Awaited<ReturnType<typeof createOwner>>;
const addFiles = async (...names: string[]) => {
  for (const name of names) await createStoredFile(owner, owner.rootId, name);
};

beforeEach(async () => {
  await sql(
    `TRUNCATE "Instance", "User", "BackgroundJob", "WorkerInstance" CASCADE`,
  );
  await createInstance();
  owner = await createOwner();
});

afterEach(async () => {
  await rm(realDisk, { recursive: true, force: true });
  for (const name of await readdir(root))
    await rm(path.join(root, name), { recursive: true });
});

it("marks the folder of a new Staaash, and misses it when the disk is gone", async () => {
  expect(await isThere()).toBe(true);
  const id = await knownId();
  expect(id).toBeTruthy();
  expect(await readFile(mark, "utf8")).toBe(`${id}\n`);

  await unmount();
  expect(await isThere()).toBe(false);
  expect(await readdir(root)).toEqual([]);
  await mount();
  expect(await isThere()).toBe(true);
});

it("marks the folder of an older Staaash only when its files are in it", async () => {
  await addFiles("a.txt", "b.txt", "c.txt");
  await unmount();
  // Files that went into the empty folder before this check existed.
  await addFiles("later.txt");
  // An older Staaash called every file lost while the disk was gone.
  await sql(`UPDATE "File" SET "storageStatus" = 'missing'`);
  expect(await isThere()).toBe(false);
  expect(await knownId()).toBeNull();

  await mount();
  expect(await isThere()).toBe(true);
  expect(await knownId()).toBeTruthy();
});

it("knows the folder of an older Staaash that stopped halfway through a rename", async () => {
  await addFiles("Trip/a.txt", "Trip/b.txt");
  const [sourceKey, targetKey] = ["Trip", "Holiday"].map(
    (name) => `files/${owner.id}/${name}`,
  );
  const mutation = await insert("StorageMutation", {
    ownerUserId: owner.id,
    kind: "rename",
    status: "running",
    intentJson: {},
  });
  await insert("StorageMutationStep", {
    mutationId: mutation.id,
    ordinal: 0,
    action: "rename",
    sourceKey,
    targetKey,
  });
  await rename(path.join(root, sourceKey!), path.join(root, targetKey!));

  await unmount();
  expect(await isThere()).toBe(false);
  await mount();
  expect(await isThere()).toBe(true);
});

it("marks the folder again when only the mark is gone", async () => {
  await addFiles("a.txt");
  await isThere();
  const id = await knownId();
  await rm(mark);
  expect(await isThere()).toBe(true);
  expect(await readFile(mark, "utf8")).toBe(`${id}\n`);
});

it("refuses the folder of another Staaash", async () => {
  await addFiles("a.txt");
  await isThere();
  await unmount();
  await writeFile(mark, "another-staaash\n");
  expect(await isThere()).toBe(false);
  expect(await readFile(mark, "utf8")).toBe("another-staaash\n");
});

it("takes an empty folder when the owner leaves an empty mark in it", async () => {
  await addFiles("a.txt");
  await isThere();
  await unmount();
  await writeFile(mark, "");
  expect(await isThere()).toBe(true);
  expect(await readFile(mark, "utf8")).toBe(`${await knownId()}\n`);
});

it("gives the server and the worker the same ID when both mark at once", async () => {
  await Promise.all([claimFilesFolder(root), claimFilesFolder(root)]);
  expect(await readFile(mark, "utf8")).toBe(`${await knownId()}\n`);
});

it("closes the web server without making folders, and opens by itself", async () => {
  await addFiles("a.txt");
  await isThere();
  await unmount();
  const get = (url: string) => app.request(`http://localhost${url}`);
  for (const url of ["/api/views/home", "/s/some-link/view", "/mcp"]) {
    const answer = await get(url);
    expect([url, answer.status]).toEqual([url, 503]);
    expect(await answer.json()).toMatchObject({ code: "FILES_DISK_MISSING" });
  }
  expect(await (await get("/api/views/entry")).json()).toEqual({
    state: "files-missing",
    instanceName: "Test drive",
  });
  // The page of a share says so itself; only the app that builds pages has it.
  for (const url of [
    "/s/some-link",
    "/s/some-link/",
    "/s/some-link/f/1",
    "/s/some-link/files/1",
  ])
    expect([url, (await get(url)).status]).toEqual([url, 404]);
  expect((await get("/api/health/live")).status).toBe(200);
  const ready = await get("/api/health/ready");
  expect(ready.status).toBe(503);
  expect((await ready.json()).failures).toContain("STORAGE_UNAVAILABLE");
  expect(await readdir(root)).toEqual([]);

  await mount();
  vi.spyOn(performance, "now").mockReturnValue(performance.now() + 60_000);
  expect((await get("/api/views/home")).status).toBe(401);
  vi.restoreAllMocks();
});

it("answers health without writing, until an upload finds the disk broken", async () => {
  const health = async () =>
    (await (await app.request("/api/health/ready")).json()).checks.storage;
  const tested = path.join(root, "tmp", "capability");
  const start = Date.now();
  // Late enough to forget what the other tests found.
  const clock = vi.spyOn(Date, "now").mockReturnValue(start + 120_000);
  await prepareStaging();
  expect(await health()).toBe("healthy");
  const { ctimeMs } = await stat(tested);

  clock.mockReturnValue(start + 240_000);
  expect(await health()).toBe("healthy");
  expect((await stat(tested)).ctimeMs).toBe(ctimeMs);

  await rm(tested, { recursive: true });
  await writeFile(tested, "");
  expect(await health()).toBe("healthy");
  await prepareStaging();
  expect(await health()).toBe("error");
  vi.restoreAllMocks();
});

it("marks no file as lost while the disk is gone", async () => {
  await addFiles("photo.jpg");
  await isThere();
  const [file] = await rows("File");
  await unmount();
  await expect(
    markContentMissing({ id: file!.id as string, storageRevision: 0 }),
  ).rejects.toMatchObject({ code: "FILES_DISK_MISSING" });
  expect((await rows("File"))[0]!.storageStatus).toBe("available");
});

it("keeps a backup waiting until the disk is back", async () => {
  await addFiles("a.txt");
  await isThere();
  const workerId = "files-disk-worker";
  await registerWorkerInstance({
    id: workerId,
    hostname: "test-host",
    pid: 1,
    version: "1.0.0",
  });
  const runner = new WorkerRunner({
    workerId,
    storagePaths: getWorkerStoragePaths(),
    lane: "backup",
  });
  await requestBackupRun();
  await unmount();
  expect(await runner.drainDueJobs()).toBe(false);
  expect((await rows("BackgroundJob"))[0]!.status).toBe("queued");
  await mount();
  expect(await runner.drainDueJobs()).toBe(true);
});
