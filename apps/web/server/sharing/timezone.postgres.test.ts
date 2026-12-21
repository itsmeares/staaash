import { randomUUID } from "node:crypto";

import { getPrisma } from "@staaash/db/client";
import { Client } from "pg";
import { afterAll, expect, inject, it } from "vite-plus/test";

import { getSharesPage } from "./page";

const globalForPrisma = globalThis as typeof globalThis & {
  __staaashDatabase?: {
    uploadPool: { end(): Promise<void> };
    prisma: { $disconnect(): Promise<void> };
    storagePrisma: { $disconnect(): Promise<void> };
  };
};

const resetPools = async () => {
  if (!globalForPrisma.__staaashDatabase) return;
  await globalForPrisma.__staaashDatabase.storagePrisma.$disconnect();
  await globalForPrisma.__staaashDatabase.uploadPool.end();
  await globalForPrisma.__staaashDatabase.prisma.$disconnect();
  delete globalForPrisma.__staaashDatabase;
};

const setDatabaseTimezone = async (timezone: string) => {
  const admin = new Client({ connectionString: inject("postgresDatabaseUrl") });
  await admin.connect();
  try {
    await admin.query(
      `ALTER DATABASE "${inject("postgresDatabaseName")}" SET timezone = '${timezone}'`,
    );
  } finally {
    await admin.end();
  }
};

afterAll(async () => {
  await resetPools();
  await setDatabaseTimezone("UTC");
});

it("lists a share that expires in an hour as active on a non-UTC server", async () => {
  const db = getPrisma();
  const id = randomUUID();
  const owner = await db.user.create({
    data: {
      id,
      email: `${id}@timezone.test`,
      storageId: id,
      passwordHash: "test-only",
    },
  });
  const root = await db.folder.create({
    data: { ownerUserId: owner.id, name: "Files", isFilesRoot: true },
  });
  const folder = await db.folder.create({
    data: { ownerUserId: owner.id, name: "Shared", parentId: root.id },
  });
  const share = await db.shareLink.create({
    data: {
      createdByUserId: owner.id,
      targetType: "folder",
      folderId: folder.id,
      tokenHash: randomUUID(),
      tokenLookupKey: randomUUID(),
      expiresAt: new Date(Date.now() + 3_600_000),
    },
  });

  // A Windows install can leave the database in the computer's zone. New app
  // connections must still read NOW() in UTC, or this active share looks
  // expired as soon as that zone is ahead of UTC.
  await resetPools();
  await setDatabaseTimezone("Asia/Tokyo");

  const page = await getSharesPage(
    { actorUserId: owner.id, actorRole: "member" },
    "http://localhost",
    true,
  );

  expect(page.items.map((item) => item.id)).toContain(share.id);
});
