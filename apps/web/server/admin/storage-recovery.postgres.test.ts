import { randomUUID } from "node:crypto";
import { expect, it } from "vite-plus/test";
import { getDb, toJson } from "@staaash/db/client";
import { getStorageMutationHealth } from "@staaash/db/storage-mutations";

it("finds a selected recovery beyond the health preview and drops it once finished", async () => {
  const db = getDb();
  const owner = await db
    .insertInto("User")
    .values({
      email: `${randomUUID()}@recovery.test`,
      storageId: randomUUID(),
      passwordHash: "test-only",
    })
    .returningAll()
    .executeTakeFirstOrThrow();
  const ids = Array.from({ length: 26 }, () => randomUUID());
  await db
    .insertInto("StorageMutation")
    .values(
      ids.map((id, index) => ({
        id,
        ownerUserId: owner.id,
        kind: "folder_move",
        status: "recovery_required",
        intentJson: toJson({}),
        lastError: "Both rename source and target exist.",
        createdAt: new Date(2026, 0, 1, 0, index),
      })),
    )
    .execute();
  const selectedId = ids.at(-1)!;
  const preview = await getStorageMutationHealth();
  expect(preview.active).toHaveLength(25);
  expect(preview.active.some((mutation) => mutation.id === selectedId)).toBe(
    false,
  );

  const selected = await getStorageMutationHealth(new Date(), selectedId);
  expect(selected.active).toMatchObject([
    {
      id: selectedId,
      status: "recovery_required",
      lastError: "Both rename source and target exist.",
      canRetryNow: false,
    },
  ]);
  expect(selected.active).toHaveLength(1);
  expect(
    (await getStorageMutationHealth(new Date(), "missing")).active,
  ).toEqual([]);

  await db
    .updateTable("StorageMutation")
    .set({ status: "succeeded" })
    .where("id", "=", selectedId)
    .returning("id")
    .executeTakeFirstOrThrow();
  expect(
    (await getStorageMutationHealth(new Date(), selectedId)).active,
  ).toEqual([]);
});

it("shows no names from inside Locked on a stuck change", async () => {
  const db = getDb();
  const owner = await db
    .insertInto("User")
    .values({
      email: `${randomUUID()}@recovery.test`,
      storageId: randomUUID(),
      passwordHash: "test-only",
    })
    .returningAll()
    .executeTakeFirstOrThrow();
  const id = randomUUID();
  const secret = `files/${owner.storageId}/.staaash-locked/Tax return.pdf`;
  await db
    .insertInto("StorageMutation")
    .values({
      id,
      ownerUserId: owner.id,
      kind: "file_move",
      status: "recovery_required",
      intentJson: toJson({}),
      lastError: `ENOENT: no such file or directory, rename '/srv/${secret}' -> '/srv/files/x/a.pdf'`,
    })
    .execute();

  await db
    .insertInto("StorageMutationStep")
    .values({
      mutationId: id,
      ordinal: 0,
      action: "rename",
      sourceKey: secret,
      targetKey: `files/${owner.storageId}/Inbox/a.pdf`,
    })
    .execute();
  const [mutation] = (await getStorageMutationHealth(new Date(), id)).active;
  expect(mutation).toMatchObject({
    lastError:
      "ENOENT: no such file or directory, rename 'Locked item' -> '/srv/files/x/a.pdf'",
    safePathLabels: ["files/…/Locked item", "files/…/a.pdf"],
  });
});
