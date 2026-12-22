import { randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, rename, writeFile } from "node:fs/promises";
import path from "node:path";

import { expect, it } from "vite-plus/test";

import {
  getWorkerStoragePaths,
  recoverPendingDeletes,
} from "../../worker/src/storage-maintenance.js";
import { createOwner, createStoredFile, sql } from "./plain-sql.test-helper";
import { getStoragePath } from "./storage";

it("puts a half-deleted file back only while the drive still lists it", async () => {
  const { pendingDeleteRoot, filesRoot } = getWorkerStoragePaths();
  await mkdir(pendingDeleteRoot, { recursive: true });
  const owner = await createOwner();
  const setAside = async (name: string) => {
    const file = await createStoredFile(owner, owner.rootId, name);
    const originalStorageKey = file.storageKey as string;
    const operationId = randomUUID();
    const quarantineBlobPath = path.join(
      pendingDeleteRoot,
      `${operationId}.bin`,
    );
    const quarantineManifestPath = path.join(
      pendingDeleteRoot,
      `${operationId}.json`,
    );
    await rename(getStoragePath(originalStorageKey), quarantineBlobPath);
    await writeFile(
      quarantineManifestPath,
      JSON.stringify({
        operationId,
        createdAt: new Date().toISOString(),
        fileId: file.id,
        originalStorageKey,
        originalPath: getStoragePath(originalStorageKey),
        quarantineBlobPath,
        quarantineManifestPath,
      }),
    );
    return { id: file.id, path: getStoragePath(originalStorageKey) };
  };
  const listed = await setAside("listed.txt");
  const deleted = await setAside("deleted.txt");
  await sql(`DELETE FROM "File" WHERE id = $1`, [deleted.id]);

  await recoverPendingDeletes({ pendingDeleteRoot, filesRoot });

  expect(await readFile(listed.path, "utf8")).toBe("bytes of listed.txt");
  await expect(readFile(deleted.path)).rejects.toMatchObject({
    code: "ENOENT",
  });
  expect(await readdir(pendingDeleteRoot)).toEqual([]);
});
