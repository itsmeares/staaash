import { randomUUID } from "node:crypto";
import { expect, it } from "vite-plus/test";
import { getPrisma, Prisma } from "@staaash/db/client";
import { pruneSucceededStorageMutationResults } from "@staaash/db/storage-mutations";

const db = getPrisma();
const cutoff = new Date("2020-01-01T00:00:00.000Z");
const longAgo = new Date("2019-06-01T00:00:00.000Z");

const createMutation = (
  ownerUserId: string,
  data: Partial<Prisma.StorageMutationUncheckedCreateInput>,
) =>
  db.storageMutation.create({
    data: {
      kind: "test",
      status: "succeeded",
      ownerUserId,
      intentJson: {},
      resultJson: { kept: true },
      completedAt: longAgo,
      ...data,
    },
  });

const rowState = async (id: string) => {
  const [row] = await db.$queryRaw<
    Array<{ version: string; result: string | null }>
  >`SELECT xmin::text AS version, jsonb_typeof("resultJson"::jsonb) AS result FROM "StorageMutation" WHERE id = ${id}`;
  return row;
};

it("clears each old result once and leaves results that are still needed", async () => {
  const id = randomUUID();
  const { id: ownerUserId } = await db.user.create({
    data: { id, email: `${id}@retention.test`, storageId: `storage-${id}` },
  });
  const old = await createMutation(ownerUserId, {});
  const recent = await createMutation(ownerUserId, { completedAt: new Date() });
  const runningParent = await createMutation(ownerUserId, {
    status: "running",
    completedAt: null,
  });
  const waitingChild = await createMutation(ownerUserId, {
    parentId: runningParent.id,
  });
  // Releases before this fix cleared results to a JSON null.
  const clearedBefore = await createMutation(ownerUserId, {
    resultJson: Prisma.JsonNull,
  });
  const clearedBeforeState = await rowState(clearedBefore.id);

  expect(await pruneSucceededStorageMutationResults(cutoff)).toBe(1);

  const oldState = await rowState(old.id);
  expect(oldState.result).toBeNull();
  expect((await rowState(recent.id)).result).toBe("object");
  expect((await rowState(waitingChild.id)).result).toBe("object");
  expect(await rowState(clearedBefore.id)).toEqual(clearedBeforeState);

  expect(await pruneSucceededStorageMutationResults(cutoff)).toBe(0);
  expect(await rowState(old.id)).toEqual(oldState);
});
