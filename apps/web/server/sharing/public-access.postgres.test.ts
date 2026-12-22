import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, it, vi } from "vite-plus/test";
import { getDb, toJson } from "@staaash/db/client";
import { createFilesRepository } from "@/server/files/repository";
import { createSharingService } from "./service";
import { createSharedFolderArchive } from "./archive";

it("serves complete scoped shares and archives, and fails closed across access changes", async () => {
  const db = getDb();
  const owner = await db
    .insertInto("User")
    .values({
      email: `${randomUUID()}@public.test`,
      storageId: randomUUID(),
      passwordHash: "test-only",
    })
    .returningAll()
    .executeTakeFirstOrThrow();
  const root = await db
    .insertInto("Folder")
    .values({ ownerUserId: owner.id, name: "Files", isFilesRoot: true })
    .returningAll()
    .executeTakeFirstOrThrow();
  const shared = await db
    .insertInto("Folder")
    .values({ ownerUserId: owner.id, name: "Shared", parentId: root.id })
    .returningAll()
    .executeTakeFirstOrThrow();
  const deep = await db
    .insertInto("Folder")
    .values({ ownerUserId: owner.id, name: "Deep", parentId: shared.id })
    .returningAll()
    .executeTakeFirstOrThrow();
  const empty = await db
    .insertInto("Folder")
    .values({ ownerUserId: owner.id, name: "Empty", parentId: deep.id })
    .returningAll()
    .executeTakeFirstOrThrow();
  const privateFolder = await db
    .insertInto("Folder")
    .values({ ownerUserId: owner.id, name: "Private", parentId: root.id })
    .returningAll()
    .executeTakeFirstOrThrow();
  const bytes = Buffer.from("public fake bytes");
  const storageKey = `files/${owner.storageId}/Shared/Deep/target.txt`;
  const file = await db
    .insertInto("File")
    .values({
      ownerUserId: owner.id,
      folderId: deep.id,
      originalName: "target.txt",
      storageKey,
      mimeType: "text/plain",
      sizeBytes: bytes.length,
    })
    .returningAll()
    .executeTakeFirstOrThrow();
  const filePath = path.join(process.env.UPLOAD_LOCATION!, storageKey);
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, bytes);
  const repository = createFilesRepository();
  const service = createSharingService({ filesRepo: repository });
  const created = await service.createOrReissueShare({
    actorUserId: owner.id,
    actorRole: "member",
    targetType: "folder",
    folderId: shared.id,
  });
  vi.spyOn(repository, "listFoldersByOwner").mockRejectedValue(
    new Error("Unrelated folders"),
  );
  vi.spyOn(repository, "listFilesByOwner").mockRejectedValue(
    new Error("Unrelated files"),
  );
  const input = { token: created.token, fileId: file.id };
  const listing = await service.resolvePublicShare({
    token: created.token,
    requestedFolderId: deep.id,
  });
  expect(listing).toMatchObject({
    kind: "folder",
    listing: {
      childFolders: [expect.objectContaining({ id: empty.id })],
      files: [expect.objectContaining({ id: file.id })],
    },
  });
  expect(await service.getSharedNestedFileContent(input)).toMatchObject({
    file: { id: file.id },
    downloadDisabled: false,
    hasPassword: false,
  });
  const other = await db
    .insertInto("User")
    .values({
      email: `${randomUUID()}@public.test`,
      storageId: randomUUID(),
      passwordHash: "test-only",
    })
    .returningAll()
    .executeTakeFirstOrThrow();
  const foreignKey = `files/${other.storageId}/foreign.txt`;
  const foreign = await db
    .insertInto("File")
    .values({
      ownerUserId: other.id,
      folderId: deep.id,
      originalName: "foreign.txt",
      storageKey: foreignKey,
      mimeType: "text/plain",
      sizeBytes: 1,
    })
    .returningAll()
    .executeTakeFirstOrThrow();
  const foreignPath = path.join(process.env.UPLOAD_LOCATION!, foreignKey);
  await mkdir(path.dirname(foreignPath), { recursive: true });
  await writeFile(foreignPath, "f");
  await expect(
    service.getSharedNestedFileContent({
      token: created.token,
      fileId: foreign.id,
    }),
  ).rejects.toMatchObject({ code: "SHARE_ACCESS_DENIED" });
  await expect(
    service.getSharedNestedFileDownload({
      token: created.token,
      fileId: foreign.id,
    }),
  ).rejects.toMatchObject({ code: "SHARE_ACCESS_DENIED" });
  const archive = await service.createFolderArchive({ token: created.token });
  const zip = Buffer.concat(await archive.stream.toArray());
  for (const name of [
    "Shared/",
    "Shared/Deep/",
    "Shared/Deep/Empty/",
    "Shared/Deep/target.txt",
  ])
    expect(zip.includes(Buffer.from(name))).toBe(true);
  expect(zip.includes(Buffer.from("Private"))).toBe(false);
  expect(zip.includes(Buffer.from("foreign.txt"))).toBe(false);
  await db
    .updateTable("ShareLink")
    .set({ downloadDisabled: true })
    .where("id", "=", created.share.id)
    .returning("id")
    .executeTakeFirstOrThrow();
  expect(await service.getSharedNestedFileContent(input)).toMatchObject({
    downloadDisabled: true,
  });
  await expect(
    service.getSharedNestedFileDownload(input),
  ).rejects.toMatchObject({ code: "SHARE_DOWNLOAD_DISABLED" });
  await expect(
    service.createFolderArchive({ token: created.token }),
  ).rejects.toMatchObject({ code: "SHARE_DOWNLOAD_DISABLED" });
  await db
    .updateTable("ShareLink")
    .set({ downloadDisabled: false })
    .where("id", "=", created.share.id)
    .returning("id")
    .executeTakeFirstOrThrow();
  const mutation = await db
    .insertInto("StorageMutation")
    .values({
      ownerUserId: owner.id,
      kind: "move",
      status: "recovery_required",
      intentJson: toJson({}),
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  await db
    .insertInto("StorageMutationEntity")
    .values({
      mutationId: mutation.id,
      entityType: "file",
      entityId: file.id,
      preRevision: 0,
      postRevision: 1,
    })
    .execute();
  await expect(
    service.getSharedNestedFileDownload(input),
  ).rejects.toMatchObject({
    code: "STORAGE_RECOVERY_REQUIRED",
    mutationId: mutation.id,
  });
  await expect(
    service.createFolderArchive({ token: created.token }),
  ).rejects.toMatchObject({ code: "STORAGE_RECOVERY_REQUIRED" });
  const storedFile = await repository.findFileById(file.id);
  const sharedFolder = await repository.findFolderById(shared.id);
  expect(storedFile).not.toBeNull();
  expect(sharedFolder).not.toBeNull();
  await expect(
    createSharedFolderArchive({
      rootFolder: sharedFolder!,
      folders: [sharedFolder!],
      files: [
        ...Array.from({ length: 70_000 }, (_, index) => ({
          ...storedFile!,
          id: `unrelated-${index}`,
        })),
        storedFile!,
      ],
    }),
  ).rejects.toMatchObject({
    code: "STORAGE_RECOVERY_REQUIRED",
    mutationId: mutation.id,
  });
  await db
    .updateTable("StorageMutation")
    .set({ status: "aborted" })
    .where("id", "=", mutation.id)
    .returning("id")
    .executeTakeFirstOrThrow();
  await db
    .updateTable("File")
    .set({ folderId: privateFolder.id })
    .where("id", "=", file.id)
    .returning("id")
    .executeTakeFirstOrThrow();
  await expect(service.getSharedNestedFileContent(input)).rejects.toMatchObject(
    { code: "SHARE_ACCESS_DENIED" },
  );
  await db
    .updateTable("File")
    .set({ folderId: deep.id })
    .where("id", "=", file.id)
    .returning("id")
    .executeTakeFirstOrThrow();
  await db
    .updateTable("Folder")
    .set({ deletedAt: new Date() })
    .where("id", "=", deep.id)
    .returning("id")
    .executeTakeFirstOrThrow();
  await expect(service.getSharedNestedFileContent(input)).rejects.toMatchObject(
    { code: "SHARE_ACCESS_DENIED" },
  );
  await expect(
    service.resolvePublicShare({
      token: created.token,
      requestedFolderId: empty.id,
    }),
  ).rejects.toMatchObject({ code: "SHARE_ACCESS_DENIED" });
  await db
    .updateTable("ShareLink")
    .set({ revokedAt: new Date() })
    .where("id", "=", created.share.id)
    .returning("id")
    .executeTakeFirstOrThrow();
  await expect(service.getSharedNestedFileContent(input)).rejects.toMatchObject(
    { code: "SHARE_INVALID" },
  );
});
