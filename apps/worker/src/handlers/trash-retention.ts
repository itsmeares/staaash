import { z } from "zod";
import {
  type Database,
  type Db,
  getDb,
  type Selectable,
} from "@staaash/db/client";
import type { BackgroundJobRecord } from "@staaash/db/jobs";
import { getWorkerStoragePaths } from "../storage-maintenance.js";
import { assertStorageFilesystemSupported } from "@staaash/db/storage-mutation-executor";
import {
  claimStorageMutation,
  prepareStorageMutationParent,
} from "@staaash/db/storage-mutations";
import { hashWorkerStorageRequest } from "../durable-storage-mutation.js";
import { recoverStorageMutationParent } from "./storage-mutation-parent-recovery.js";
import type { TrashItemIdentity } from "./trash-retention-eligibility.js";

const trashEnvSchema = z.object({
  UPLOAD_LOCATION: z.string().trim().min(1),
});

// The column default, for a drive whose settings were never saved.
const DEFAULT_TRASH_RETENTION_DAYS = 30;

type FileRecord = Awaited<
  ReturnType<typeof loadExpiredFiles>
>["expiredFiles"][number];

type FolderRecord = Pick<
  Selectable<Database["Folder"]>,
  "id" | "ownerUserId" | "parentId" | "deletedAt" | "trashEntryId"
>;

type FolderRoot = FolderRecord & { storageRevision: number };

const isRetentionRootFolder = (
  folder: FolderRecord,
  parentFolderById: Map<string, FolderRecord>,
) => {
  if (folder.parentId === null) {
    return true;
  }

  const parent = parentFolderById.get(folder.parentId);

  return (
    !parent ||
    parent.deletedAt === null ||
    parent.trashEntryId !== folder.trashEntryId
  );
};

const loadExpiredFiles = async (db: Db, cutoff: Date) => {
  const expiredFiles = await db
    .selectFrom("File")
    .select([
      "id",
      "ownerUserId",
      "folderId",
      "deletedAt",
      "storageRevision",
      "trashEntryId",
    ])
    .where("deletedAt", "<=", cutoff)
    .execute();
  const folderIds = [
    ...new Set(expiredFiles.flatMap((file) => file.folderId ?? [])),
  ];
  const parentFolders = await db
    .selectFrom("Folder")
    .select(["id", "ownerUserId", "parentId", "deletedAt", "trashEntryId"])
    .where("id", "in", folderIds)
    .execute();
  return {
    expiredFiles,
    parentFolderById: new Map(
      parentFolders.map((folder) => [folder.id, folder]),
    ),
  };
};

const isNestedInSameTrashEntry = (
  file: FileRecord,
  parentFolderById: Map<string, FolderRecord>,
) => {
  if (!file.folderId) return false;
  const parent = parentFolderById.get(file.folderId);
  return Boolean(
    parent?.deletedAt && parent.trashEntryId === file.trashEntryId,
  );
};

const loadExpiredFolderRoots = async (db: Db, cutoff: Date) => {
  const expiredFolders = await db
    .selectFrom("Folder")
    .select([
      "id",
      "ownerUserId",
      "parentId",
      "deletedAt",
      "storageRevision",
      "trashEntryId",
    ])
    .where("deletedAt", "<=", cutoff)
    // Trash from before 1.0 has no folder of its own and cannot be purged. It
    // stays, so it cannot stop the rest of the trash from being cleaned up.
    .where((eb) =>
      eb.not(
        eb.exists(
          eb
            .selectFrom("TrashEntry")
            .select("TrashEntry.id")
            .whereRef("TrashEntry.id", "=", "Folder.trashEntryId")
            .where("TrashEntry.layoutVersion", "=", "legacy"),
        ),
      ),
    )
    .execute();
  const parentIds = [
    ...new Set(expiredFolders.flatMap((folder) => folder.parentId ?? [])),
  ];
  const parents = await db
    .selectFrom("Folder")
    .select(["id", "ownerUserId", "parentId", "deletedAt", "trashEntryId"])
    .where("id", "in", parentIds)
    .execute();
  const parentById = new Map(parents.map((folder) => [folder.id, folder]));
  return expiredFolders.filter((folder) =>
    isRetentionRootFolder(folder, parentById),
  );
};

type RetentionItem = TrashItemIdentity & {
  id: string;
  kind: "file" | "folder";
};

const addRetentionItem = (
  itemsByOwner: Map<string, RetentionItem[]>,
  ownerUserId: string,
  item: RetentionItem,
) => {
  const items = itemsByOwner.get(ownerUserId);
  if (items) {
    items.push(item);
    return;
  }
  itemsByOwner.set(ownerUserId, [item]);
};

const buildRetentionItemsByOwner = ({
  expiredFiles,
  parentFolderById,
  expiredFolderRoots,
}: {
  expiredFiles: FileRecord[];
  parentFolderById: Map<string, FolderRecord>;
  expiredFolderRoots: FolderRoot[];
}) => {
  const itemsByOwner = new Map<string, RetentionItem[]>();
  for (const file of expiredFiles) {
    if (isNestedInSameTrashEntry(file, parentFolderById)) continue;
    addRetentionItem(itemsByOwner, file.ownerUserId, {
      id: file.id,
      kind: "file",
      deletedAt: file.deletedAt!.toISOString(),
      storageRevision: file.storageRevision,
      trashEntryId: file.trashEntryId,
    });
  }
  for (const folder of expiredFolderRoots) {
    addRetentionItem(itemsByOwner, folder.ownerUserId, {
      id: folder.id,
      kind: "folder",
      deletedAt: folder.deletedAt!.toISOString(),
      storageRevision: folder.storageRevision,
      trashEntryId: folder.trashEntryId,
    });
  }
  for (const items of itemsByOwner.values()) {
    items.sort(
      (left, right) =>
        left.kind.localeCompare(right.kind) || left.id.localeCompare(right.id),
    );
  }
  return itemsByOwner;
};

const runRetentionParent = async ({
  job,
  ownerUserId,
  orderedItems,
  cutoff,
  storagePaths,
}: {
  job: BackgroundJobRecord;
  ownerUserId: string;
  orderedItems: RetentionItem[];
  cutoff: Date;
  storagePaths: ReturnType<typeof getWorkerStoragePaths>;
}) => {
  await assertStorageFilesystemSupported(storagePaths.filesRoot);
  const intent = {
    version: 1,
    metadataOperations: [],
    cutoff: cutoff.toISOString(),
    orderedItems,
  };
  // The cutoff stays out of the hash: the trash days can change between
  // retries, and a retry must resume the parent the first attempt stored.
  const requestHash = hashWorkerStorageRequest({
    kind: "trash_retention",
    jobId: job.id,
    ownerUserId,
  });
  const prepared = await prepareStorageMutationParent({
    kind: "trash_retention",
    ownerUserId,
    idempotencyKey: `trash-retention:${job.id}:${ownerUserId}`,
    requestHash,
    intentJson: intent,
  });
  if (prepared.mutation.status === "succeeded") return;
  const leaseOwner = `trash-retention:${process.pid}:${job.id}`;
  const claimed = await claimStorageMutation({
    id: prepared.mutation.id,
    leaseOwner,
  });
  if (!claimed) {
    throw new Error("Trash-retention parent is already recovering.");
  }
  await recoverStorageMutationParent({
    parent: claimed,
    leaseOwner,
    storagePaths,
  });
};

const runDurableTrashRetention = async ({
  job,
  cutoff,
  storagePaths,
  db,
  expiredFiles,
  parentFolderById,
}: {
  job: BackgroundJobRecord;
  cutoff: Date;
  storagePaths: ReturnType<typeof getWorkerStoragePaths>;
  db: Db;
  expiredFiles: FileRecord[];
  parentFolderById: Map<string, FolderRecord>;
}) => {
  const expiredFolderRoots = await loadExpiredFolderRoots(db, cutoff);
  const itemsByOwner = buildRetentionItemsByOwner({
    expiredFiles,
    parentFolderById,
    expiredFolderRoots,
  });
  for (const [ownerUserId, orderedItems] of itemsByOwner) {
    await runRetentionParent({
      job,
      ownerUserId,
      orderedItems,
      cutoff,
      storagePaths,
    });
  }
};

export const handleTrashRetention = async (
  job: BackgroundJobRecord,
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> => {
  trashEnvSchema.parse(env);
  const storagePaths = getWorkerStoragePaths(env);
  const db = getDb();
  const settings = await db
    .selectFrom("SystemSettings")
    .select("trashRetentionDays")
    .where("id", "=", "singleton")
    .executeTakeFirst();
  const days = settings?.trashRetentionDays ?? DEFAULT_TRASH_RETENTION_DAYS;
  const cutoff = new Date(job.createdAt.getTime() - days * 24 * 60 * 60 * 1000);
  const { expiredFiles, parentFolderById } = await loadExpiredFiles(db, cutoff);
  await runDurableTrashRetention({
    job,
    cutoff,
    storagePaths,
    db,
    expiredFiles,
    parentFolderById,
  });
};
