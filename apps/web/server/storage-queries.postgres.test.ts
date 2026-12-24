import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";

import { ensureBackgroundJobScheduled } from "@staaash/db/jobs";
import { Client } from "pg";
import { expect, it, vi } from "vite-plus/test";

import { handleRestoreReconciliation } from "../../worker/src/handlers/restore-reconciliation.js";
import { getWorkerStoragePaths } from "../../worker/src/storage-maintenance.js";
import { createFilesService } from "./files/service";
import {
  createFolder,
  createInstance,
  createOwner,
  createStoredFile,
} from "./plain-sql.test-helper";
import { claimFilesFolder } from "@staaash/db/files-folder";
import { getStoragePath, getStorageRoot } from "./storage";

/**
 * A wrong lock or filter in this SQL can lose a file and still pass a test, so
 * a change to it has to show up in review. After a wanted change, run
 * `pnpm --filter web test:postgres server/storage-queries.postgres.test.ts -u`.
 */
it("sends the reviewed SQL for storage changes and restore checks", async () => {
  await createInstance();
  await claimFilesFolder(getStorageRoot());
  const service = createFilesService();
  const owner = await createOwner();
  const { actor, rootId } = owner;
  const target = await createFolder(owner, rootId, "Target");
  const lost = await createStoredFile(owner, rootId, "lost.txt");
  await rm(getStoragePath(lost.storageKey as string));
  const upload = (folderId: string, text: string, replace = false) =>
    service.uploadFiles({
      ...actor,
      folderId,
      idempotencyKey: randomUUID(),
      items: [
        {
          clientKey: "a",
          originalName: "a.txt",
          conflictStrategy: replace ? "replace" : "fail",
          file: new File([text], "a.txt"),
        },
      ],
    });

  // Filters on a status or a kind send it as a value, not as part of the SQL.
  const showWords = (text: string, values: unknown[] = []) =>
    text.startsWith("insert")
      ? text
      : text.replace(/\$(\d+)/g, (place, number) => {
          const value = values[Number(number) - 1];
          const isWord = (word: unknown) =>
            typeof word === "string" && /^[a-z_]+$/.test(word);
          return isWord(value) ||
            (Array.isArray(value) && value.length > 0 && value.every(isWord))
            ? JSON.stringify(value)
            : place;
        });
  const sent = new Set<string>();
  const original = Client.prototype.query;
  const spy = vi.spyOn(Client.prototype, "query").mockImplementation(function (
    this: Client,
    ...args: unknown[]
  ) {
    const [query, values] = args as [
      string | { text: string; values?: unknown[] },
      unknown[]?,
    ];
    sent.add(
      typeof query === "string"
        ? showWords(query, values)
        : showWords(query.text, query.values),
    );
    return Reflect.apply(original, this, args);
  });

  const { folder } = await service.createFolder({
    ...actor,
    parentId: rootId,
    name: "Trip",
  });
  const {
    uploadedFiles: [file],
  } = await upload(folder.id, "one");
  await upload(folder.id, "two", true);
  await service.renameFile({ ...actor, fileId: file!.id, name: "b.txt" });
  await service.moveFile({
    ...actor,
    fileId: file!.id,
    destinationFolderId: target.id,
  });
  await service.trashFile({ ...actor, fileId: file!.id });
  await service.restoreFile({ ...actor, fileId: file!.id });
  await service.renameFolder({ ...actor, folderId: folder.id, name: "Trips" });
  await service.moveFolder({
    ...actor,
    folderId: folder.id,
    destinationFolderId: target.id,
  });
  await service.trashFolder({ ...actor, folderId: target.id });
  await service.restoreFolder({ ...actor, folderId: target.id });
  await service.trashFile({ ...actor, fileId: file!.id });
  await service.deleteFile({ ...actor, fileId: file!.id });

  const { job } = await ensureBackgroundJobScheduled({
    kind: "restore.reconcile",
    runAt: new Date(),
    payloadJson: {},
  });
  await handleRestoreReconciliation(job, getWorkerStoragePaths());
  spy.mockRestore();

  await expect(
    [...sent]
      .map((text) => text.replace(/\s+/g, " ").trim())
      // A busy moment may add a retry, and a retry a rollback.
      .filter((text) => text !== "rollback")
      .sort()
      .join(";\n\n") + ";\n",
  ).toMatchFileSnapshot("storage-queries.sql");
});
