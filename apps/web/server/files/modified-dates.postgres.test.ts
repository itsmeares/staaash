import { randomUUID } from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";

import { getPrisma } from "@staaash/db/client";
import { beforeAll, expect, it } from "vite-plus/test";

import { handleRestoreReconciliation } from "../../../worker/src/handlers/restore-reconciliation";
import { getWorkerStoragePaths } from "../../../worker/src/storage-maintenance";
import { getSearchPage } from "../retrieval/search-page";
import { toPublicShareView } from "../sharing/public-view";
import { createSharingService } from "../sharing/service";
import { getStoragePath } from "../storage";
import { createPrismaFilesRepository } from "./repository";
import { createFilesService } from "./service";

const db = getPrisma();
const service = createFilesService();
const OWN = new Date("2019-05-05T10:00:00Z");
const SAVED = new Date("2023-03-03T10:00:00Z");
const UPLOADED = new Date("2023-01-01T10:00:00Z");

beforeAll(async () => {
  await db.instance.upsert({
    where: { id: "singleton" },
    create: {
      id: "singleton",
      name: "Test drive",
      authSecret: "test-only",
      storageProtocolVersion: 2,
    },
    update: { storageProtocolVersion: 2 },
  });
});

// "photo" came with its own date, "note" without one. Both were saved in 2023.
const drive = async () => {
  const id = randomUUID();
  await db.user.create({
    data: {
      id,
      email: `${id}@modified-dates.test`,
      storageId: id,
      passwordHash: "test-only",
    },
  });
  const root = await db.folder.create({
    data: { ownerUserId: id, name: "Files", isFilesRoot: true },
  });
  await mkdir(getStoragePath(`files/${id}`), { recursive: true });
  const actor = { actorUserId: id, actorRole: "member" as const };
  const { folder } = await service.createFolder({
    ...actor,
    parentId: root.id,
    name: "Trip",
  });
  const upload = async (name: string, text: string, clientModifiedAt?: Date) =>
    (
      await service.uploadFiles({
        ...actor,
        folderId: folder.id,
        idempotencyKey: randomUUID(),
        items: [
          {
            clientKey: randomUUID(),
            originalName: name,
            conflictStrategy: "replace",
            clientModifiedAt,
            file: new File([text], name, { type: "text/plain" }),
          },
        ],
      })
    ).uploadedFiles[0]!;
  const photo = await upload("trip photo.txt", "photo", OWN);
  const note = await upload("trip note.txt", "note");
  await db.file.updateMany({
    where: { ownerUserId: id },
    data: { createdAt: UPLOADED, updatedAt: SAVED },
  });
  return { id, actor, folder, photo, note, upload };
};

const runStorageCheck = async () => {
  const job = await db.backgroundJob.create({
    data: { kind: "restore.reconcile", payloadJson: {}, runAt: new Date() },
  });
  await handleRestoreReconciliation(job, getWorkerStoragePaths());
};

const datesOf = (items: { id: string; modifiedAt: Date }[]) =>
  Object.fromEntries(items.map((item) => [item.id, item.modifiedAt]));

it("shows one modified date everywhere, and a storage check does not move it", async () => {
  const { id, actor, folder, photo, note, upload } = await drive();
  const repository = createPrismaFilesRepository();
  const sharing = createSharingService({ filesRepo: repository });
  const { token } = await sharing.createOrReissueShare({
    ...actor,
    targetType: "folder",
    folderId: folder.id,
  });
  const expected = { [photo.id]: OWN, [note.id]: SAVED };
  const expectDates = async () => {
    expect(
      datesOf(await db.file.findMany({ where: { ownerUserId: id } })),
    ).toEqual(expected);
    const share = toPublicShareView(
      await sharing.resolvePublicShare({ token }),
    );
    if (share.kind !== "folder") throw new Error("Expected a folder link.");
    expect(datesOf(share.listing.files)).toEqual(expected);
    const search = await getSearchPage(id, "trip", { kind: "file" });
    expect(datesOf(search.items)).toEqual(expected);
    expect(search.items.map((item) => item.id)).toEqual([note.id, photo.id]);
  };

  await expectDates();
  await runStorageCheck();
  expect(
    (
      await db.file.findUniqueOrThrow({ where: { id: note.id } })
    ).storageCheckedAt!.getTime(),
  ).toBeGreaterThan(Date.now() - 60_000);
  await expectDates();

  await upload("trip note.txt", "new note");
  const { versions } = await service.listFileVersions({
    ...actor,
    fileId: note.id,
  });
  expect(versions.map((version) => version.savedAt)).toEqual([SAVED]);

  await repository.markFileStorageMissing(photo.id);
  expect(
    await db.file.findUniqueOrThrow({ where: { id: photo.id } }),
  ).toMatchObject({ storageStatus: "missing", updatedAt: SAVED });
}, 60_000);

it("repairs the dates an earlier storage check moved, and no others", async () => {
  const { id, folder, photo, note, upload } = await drive();
  const replaced = await upload("replaced.txt", "one");
  await upload("replaced.txt", "two");
  const untouched = await upload("untouched.txt", "text");
  const replacedAt = (
    await db.storageMutation.findFirstOrThrow({
      where: {
        kind: "upload_replace",
        entities: { some: { entityId: replaced.id } },
      },
    })
  ).metadataCommittedAt!;
  const checkedAt = new Date(Date.now() + 86_400_000);
  await db.file.updateMany({
    where: { ownerUserId: id },
    data: {
      createdAt: UPLOADED,
      storageCheckedAt: checkedAt,
      updatedAt: new Date(checkedAt.getTime() + 4),
    },
  });
  await db.file.update({
    where: { id: untouched.id },
    data: { updatedAt: SAVED },
  });
  const folderBefore = await db.folder.findUniqueOrThrow({
    where: { id: folder.id },
  });

  const migration = await readFile(
    new URL(
      "../../../../packages/db/prisma/migrations/20261222120000_modified_dates/migration.sql",
      import.meta.url,
    ),
    "utf8",
  );
  const repair = migration.match(/^UPDATE "File"[^;]+;/m)![0];
  await db.$executeRawUnsafe(repair);

  expect(
    datesOf(await db.file.findMany({ where: { ownerUserId: id } })),
  ).toEqual({
    [photo.id]: OWN,
    [note.id]: UPLOADED,
    [replaced.id]: replacedAt,
    [untouched.id]: SAVED,
  });
  expect(
    await db.folder.findUniqueOrThrow({ where: { id: folder.id } }),
  ).toEqual(folderBefore);
});
