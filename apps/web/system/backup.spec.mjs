import { readdir, stat } from "node:fs/promises";
import path from "node:path";

import { expect, test } from "@playwright/test";

import {
  createStack,
  destroyStack,
  startApp,
  startDatabase,
} from "../../../scripts/ci/stack.mjs";
import {
  account,
  anonymous,
  compose,
  downloaded,
  json,
  signedIn,
  stack,
  unique,
  upload,
  waitFor,
} from "./support.mjs";

const backUp = async (owner) => {
  const drive = async () => {
    const response = await owner.get("/api/views/admin/backups");
    expect(response.status(), await response.text()).toBe(200);
    const { drives, run } = await response.json();
    return { ...drives.find(({ name }) => name === "disk"), run };
  };
  await waitFor(async () => (await drive()).status === "ready", "the drive");
  const known = (await drive()).backups.length;
  const enabled = await owner.put("/api/admin/backups/drive", {
    data: { name: "disk", enabled: true },
  });
  expect(enabled.status(), await enabled.text()).toBe(200);
  await json(owner, "/api/admin/backups/run", {});
  await waitFor(async () => {
    const { backups, run, lastError } = await drive();
    expect(lastError).toBeNull();
    return backups.length > known && !run;
  }, "a finished backup");
  return (await drive()).backups[0];
};

const onDisk = async (state, backup, file) =>
  stat(path.join(state.backups, backup.name, "library", file));

/** LOCK_ID in packages/db/src/migrate.ts. */
const UPDATE_LOCK = 72_707_369;
const psql = (state, options, query) =>
  compose(state, [
    "exec",
    ...options,
    "db",
    "psql",
    "-U",
    "test",
    "-d",
    state.database,
    "-c",
    query,
  ]);

// The first Staaash runs on PostgreSQL 18, the one it fills on 19, and that one's
// backup goes back to 18.
test("a backup fills a new Staaash, also when the worker dies halfway", async () => {
  test.setTimeout(400_000);
  const state = await stack();
  const owner = await signedIn();
  const member = await account(owner);
  const clone = await createStack(state.image);
  clone.postgres = "postgres:19-alpine";
  const older = await createStack(state.image);
  const ownBackups = new Map(
    [clone, older].map((fresh) => [fresh, fresh.backups]),
  );
  try {
    const { folder } = await json(
      owner,
      "/api/files/folders",
      { name: unique("Trip café") },
      201,
    );
    const { folder: empty } = await json(
      owner,
      "/api/files/folders",
      { name: "Empty", parentId: folder.id },
      201,
    );
    const name = "Résumé & notes.txt";
    const bytes = Buffer.from("the bytes that have to come back");
    const kept = await upload(owner, name, bytes, { folderId: folder.id });
    const trashed = await upload(owner, `${unique("trash")}.txt`, bytes);
    await json(owner, `/api/files/files/${trashed.id}/trash`, {});
    const theirs = Buffer.from("a member's own file");
    const memberFile = await upload(member.api, "theirs.txt", theirs);

    const lastCheck = async (user) =>
      (await (await user.get("/api/admin/integrity")).json()).latestRun;
    const checkedBefore = await lastCheck(owner);
    const first = await backUp(owner);
    expect(first.problems).toEqual([]);
    const second = await backUp(owner);
    expect(second.addedBytes).toBe(0);

    // Nothing changed, so both backups hold the same files on the disk.
    const library = path.join(state.backups, second.name, "library");
    const key = (await readdir(library, { recursive: true })).find((file) =>
      file.endsWith(name),
    );
    const inSecond = await onDisk(state, second, key);
    expect(inSecond.ino).toBe((await onDisk(state, first, key)).ino);
    expect(inSecond.nlink).toBeGreaterThanOrEqual(2);
    // Taken after the backup, so the new Staaash must not have it.
    const later = await upload(owner, `${unique("later")}.txt`, bytes);

    const openEmpty = async (fresh, backup) => {
      fresh.backups = state.backups;
      await startDatabase(fresh);
      await startApp(fresh, false, false);
      compose(fresh, ["up", "-d", "worker"]);
      const visitor = await anonymous(fresh.origin);
      const entry = async () => (await visitor.get("/api/views/entry")).json();
      await waitFor(
        async () =>
          (await entry()).found.backups.some(({ name }) => name === backup),
        "the found backup",
      );
      const restored = () =>
        waitFor(async () => {
          const now = await entry();
          expect(now.restore?.error ?? null).toBeNull();
          return now.state === "sign-in";
        }, "the restored drive");
      return { visitor, entry, restored };
    };
    const { visitor, entry, restored } = await openEmpty(clone, second.name);
    // The restore needs this lock once the files are copied, so it waits there.
    psql(
      clone,
      ["-d"],
      `SELECT pg_advisory_lock(${UPDATE_LOCK}), pg_sleep(600)`,
    );
    await waitFor(
      () =>
        psql(
          clone,
          ["-T"],
          "SELECT 'held' FROM pg_locks JOIN pg_stat_activity USING (pid) WHERE locktype = 'advisory' AND granted AND query LIKE '%pg_sleep(600)' AND pid <> pg_backend_pid()",
        ).includes("held"),
      "the lock",
    );
    await json(visitor, "/api/restore", {
      drive: "disk",
      backup: second.name,
    });
    await waitFor(
      async () => (await entry()).restore?.step === "database",
      "the copied files",
      60_000,
    );
    compose(clone, ["kill", "worker"]);
    expect((await visitor.get("/api/views/home")).status()).toBe(503);
    psql(
      clone,
      ["-T"],
      "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE query LIKE '%pg_sleep(600)' AND pid <> pg_backend_pid()",
    );
    compose(clone, ["up", "-d", "worker"]);
    await restored();

    const back = await signedIn(clone.origin);
    await downloaded(back, kept.id, bytes);
    expect(
      (await back.get(`/api/files/files/${later.id}/download`)).status(),
    ).toBe(404);
    await json(back, `/api/files/files/${trashed.id}/restore`, {});
    await downloaded(back, trashed.id, bytes);
    // The empty folder is a real one: a file can go into it.
    const added = await upload(back, "new.txt", bytes, { folderId: empty.id });
    await downloaded(back, added.id, bytes);

    const memberBack = await anonymous(clone.origin);
    await json(memberBack, "/api/auth/sign-in", {
      email: member.email,
      password: member.password,
    });
    await downloaded(memberBack, memberFile.id, theirs);

    // The check that starts by itself after a restore finds nothing wrong, also
    // when it meets one of the uploads above.
    let check;
    await waitFor(async () => {
      check = await lastCheck(back);
      // The backup may hold one from before.
      return check?.id !== checkedBefore?.id && check?.status === "succeeded";
    }, "the restore check");
    expect(check.details).toMatchObject({
      missingOriginals: [],
      orphanedStorageKeys: [],
    });

    // And the restored drive can be backed up again.
    const third = await backUp(back);
    expect(third.problems).toEqual([]);

    const last = await openEmpty(older, third.name);
    await json(last.visitor, "/api/restore", {
      drive: "disk",
      backup: third.name,
    });
    await last.restored();
    await downloaded(await signedIn(older.origin), kept.id, bytes);
  } finally {
    const removals = await Promise.allSettled(
      [...ownBackups].map(([fresh, backups]) => {
        fresh.backups = backups;
        return destroyStack(fresh);
      }),
    );
    await owner.dispose();
    // Soft, so it does not hide why the test itself failed.
    expect
      .soft(removals.filter(({ status }) => status === "rejected"))
      .toEqual([]);
  }
});
