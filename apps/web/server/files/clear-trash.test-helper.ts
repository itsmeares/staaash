import { randomUUID } from "node:crypto";

import { getDb } from "@staaash/db/client";

import { recoverStorageMutations } from "../../../worker/src/handlers/storage-mutation-recovery.js";
import { getWorkerStoragePaths } from "../../../worker/src/storage-maintenance.js";
import { startClearTrash, toClearTrashOperationResponse } from "./clear-trash";

/** Empties the trash with the worker's code, and tells how it ended. */
export const emptyTrash = async (
  actor: Parameters<typeof startClearTrash>[0],
  idempotencyKey: string = randomUUID(),
  options?: { locked?: boolean },
) => {
  const { operationId } = await startClearTrash(actor, idempotencyKey, options);
  await recoverStorageMutations({
    kinds: ["clear_trash"],
    storagePaths: getWorkerStoragePaths(),
  });
  return toClearTrashOperationResponse(
    await getDb()
      .selectFrom("StorageMutation")
      .select(["id", "status", "intentJson", "resultJson"])
      .where("id", "=", operationId)
      .executeTakeFirstOrThrow(),
  );
};
