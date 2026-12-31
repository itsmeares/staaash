import { createHash, randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { getDb, sql, toJson } from "@staaash/db/client";
import type { StorageMetadataOperation } from "@staaash/db/storage-mutations";

import { createFolder } from "../plain-sql.test-helper";
import { getStoragePath } from "../storage";

export const bytes = Buffer.from("bytes that must survive");

/** A folder with subfolders full of files, on disk and in the database. */
export async function seedLargeFolder(
  owner: { id: string; rootId: string },
  name: string,
  subfolderCount: number,
  filesPerSubfolder = 50,
) {
  const db = getDb();
  const ownerUserId = owner.id;
  const folder = await createFolder(owner, owner.rootId, name);
  const subfolders = Array.from({ length: subfolderCount }, (_, index) => ({
    id: randomUUID(),
    ownerUserId,
    name: `part-${index}`,
    parentId: folder.id,
  }));
  await db.insertInto("Folder").values(subfolders).execute();
  const contentChecksum = createHash("sha256").update(bytes).digest("hex");
  const files = subfolders.flatMap((subfolder) =>
    Array.from({ length: filesPerSubfolder }, (_, index) => ({
      id: randomUUID(),
      ownerUserId,
      folderId: subfolder.id,
      originalName: `${index}.txt`,
      storageKey: `files/${ownerUserId}/${name}/${subfolder.name}/${index}.txt`,
      mimeType: "text/plain",
      sizeBytes: bytes.length,
      contentChecksum,
    })),
  );
  await db.insertInto("File").values(files).execute();
  for (const subfolder of subfolders) {
    await mkdir(
      getStoragePath(`files/${ownerUserId}/${name}/${subfolder.name}`),
      { recursive: true },
    );
  }
  for (let index = 0; index < files.length; index += 200) {
    await Promise.all(
      files
        .slice(index, index + 200)
        .map((file) => writeFile(getStoragePath(file.storageKey), bytes)),
    );
  }
  return { folder, subfolders, files };
}

/** Gives a prepared change the operation rows 2.3 wrote for a big folder. */
export async function storeOldBulkOperations(
  mutation: { id: string; intentJson: unknown },
  operations: StorageMetadataOperation[],
) {
  await sql`
    INSERT INTO "StorageMutationOperation" ("mutationId", ordinal, operation)
    SELECT ${mutation.id}, (position - 1)::integer, operation
    FROM jsonb_array_elements(${JSON.stringify(operations)}::jsonb)
      WITH ORDINALITY AS inputs(operation, position)`.execute(getDb());
  return getDb()
    .updateTable("StorageMutation")
    .set({
      intentJson: toJson({
        ...(mutation.intentJson as object),
        bulkOperationCount: operations.length,
      }),
    })
    .where("id", "=", mutation.id)
    .returningAll()
    .executeTakeFirstOrThrow();
}
