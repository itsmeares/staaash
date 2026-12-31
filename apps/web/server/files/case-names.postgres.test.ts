import { randomUUID } from "node:crypto";
import { mkdir, readdir } from "node:fs/promises";

import { getDb } from "@staaash/db/client";
import { assertStorageFilesystemSupported } from "@staaash/db/storage-mutation-executor";
import { prepareStorageMutation } from "@staaash/db/storage-mutations";
import { beforeAll, expect, it, vi } from "vite-plus/test";

import { getStoragePath, getStorageRoot } from "../storage";
import { createFilesService } from "./service";
import { countRows } from "../count-rows.test-helper";
import {
  createFolder,
  createInstance,
  createOwner,
  insert,
} from "../plain-sql.test-helper";
import { recoverStorageMutations } from "../../../worker/src/handlers/storage-mutation-recovery.js";
import { getWorkerStoragePaths } from "../../../worker/src/storage-maintenance.js";
import { startBatchMove } from "./batch-move-request";

// `gate.size` folder creations wait for each other after their name checks,
// so each request has checked before any of them creates its folder.
const gate = vi.hoisted(() => ({
  size: 0,
  waiting: [] as Array<() => void>,
  ignoresCase: null as boolean | null,
}));
vi.mock("@/server/durable-storage-mutation", async (importOriginal) => {
  const original =
    await importOriginal<typeof import("@/server/durable-storage-mutation")>();
  const runDurableStorageMutation: typeof original.runDurableStorageMutation =
    async (input) => {
      if (input.kind === "folder_create" && gate.size > 0) {
        await new Promise<void>((resolve) => {
          gate.waiting.push(resolve);
          if (gate.waiting.length === gate.size) {
            gate.size = 0;
            for (const release of gate.waiting.splice(0)) release();
          }
        });
      }
      return original.runDurableStorageMutation(input);
    };
  return { ...original, runDurableStorageMutation };
});
// Lets a test act as if the disk ignored case, whatever disk it runs on.
vi.mock("@staaash/db/storage-mutation-executor", async (importOriginal) => {
  const original =
    await importOriginal<
      typeof import("@staaash/db/storage-mutation-executor")
    >();
  return {
    ...original,
    assertStorageFilesystemSupported: async (root: string) => {
      const traits = await original.assertStorageFilesystemSupported(root);
      return gate.ignoresCase === null
        ? traits
        : { ...traits, ignoresCase: gate.ignoresCase };
    },
  };
});

const db = getDb();
const service = createFilesService();

beforeAll(() => createInstance());

const createAtOnce = async (
  { id, rootId }: Awaited<ReturnType<typeof createOwner>>,
  names: string[],
) => {
  gate.size = names.length;
  const results = await Promise.allSettled(
    names.map((name) =>
      service.createFolder({
        actorUserId: id,
        parentId: rootId,
        name,
      }),
    ),
  );
  const rows = await db
    .selectFrom("Folder")
    .select("name")
    .where("ownerUserId", "=", id)
    .where("isFilesRoot", "=", false)
    .execute();
  const stuck = await countRows(
    db
      .selectFrom("StorageMutation")
      .where("ownerUserId", "=", id)
      .where("status", "=", "recovery_required"),
  );
  return {
    created: results.filter((result) => result.status === "fulfilled").length,
    rows: rows.map((row) => row.name),
    directories: await readdir(getStoragePath(`files/${id}`)),
    stuck,
  };
};

it(
  "gives every folder made at the same moment a directory of its own",
  { timeout: 60_000 },
  async () => {
    gate.ignoresCase = null;
    const { ignoresCase } =
      await assertStorageFilesystemSupported(getStorageRoot());
    const owner = await createOwner();

    const latin = await createAtOnce(owner, ["Foo", "foo"]);
    // Windows folds dotless ı and i to the same capital I.
    const dotless = await createAtOnce(await createOwner(), ["Dıary", "Diary"]);

    for (const outcome of [latin, dotless]) {
      expect(outcome.stuck).toBe(0);
      expect(outcome.rows).toHaveLength(outcome.directories.length);
    }
    if (ignoresCase) {
      expect(latin.created).toBe(1);
      return;
    }
    // Here the two are different folders: one may be told to try again.
    for (const name of ["Foo", "foo"].filter((n) => !latin.rows.includes(n))) {
      await service.createFolder({
        actorUserId: owner.id,
        parentId: owner.rootId,
        name,
      });
    }
    await expect(readdir(getStoragePath(`files/${owner.id}`))).resolves.toEqual(
      expect.arrayContaining(["Foo", "foo"]),
    );
  },
);

it(
  "makes one folder when Foo and foo arrive at once on a disk that ignores case",
  { timeout: 60_000 },
  async () => {
    gate.ignoresCase = true;
    try {
      const outcome = await createAtOnce(await createOwner(), ["Foo", "foo"]);

      expect(outcome).toMatchObject({ created: 1, stuck: 0 });
      expect(outcome.rows).toHaveLength(1);
    } finally {
      gate.ignoresCase = null;
    }
  },
);

it("locks a path and a spelling of it that differs only in case as one path", async () => {
  const { id } = await createOwner();
  const prepareMkdir = (name: string) =>
    prepareStorageMutation({
      kind: "folder_create",
      ownerUserId: id,
      idempotencyKey: randomUUID(),
      requestHash: randomUUID(),
      intentJson: { version: 1, metadataOperations: [] },
      steps: [
        {
          action: "mkdir",
          targetKey: `files/${id}/${name}`,
          expectedNodeType: "directory",
        },
      ],
    });

  const { mutation } = await prepareMkdir("Report");

  await expect(prepareMkdir("REPORT")).rejects.toMatchObject({
    code: "STORAGE_MUTATION_IN_PROGRESS",
  });
  // A lock taken by an older version keeps the spelling it was given.
  await db
    .updateTable("StorageMutationResource")
    .set({ resourceKey: `owner:${id}/files/${id}/Report` })
    .where("mutationId", "=", mutation.id)
    .execute();
  await expect(prepareMkdir("report/Inside")).rejects.toMatchObject({
    code: "STORAGE_MUTATION_IN_PROGRESS",
  });
});

it("refuses a new name that matches an existing one in another case when the disk ignores case", async () => {
  const { id, rootId } = await createOwner();
  await db
    .insertInto("Folder")
    .values({ ownerUserId: id, parentId: rootId, name: "Foo" })
    .execute();
  const prepareCreate = (namesIgnoreCase: boolean) => {
    const folderId = randomUUID();
    return prepareStorageMutation({
      kind: "folder_create",
      ownerUserId: id,
      idempotencyKey: randomUUID(),
      requestHash: randomUUID(),
      namesIgnoreCase,
      intentJson: {
        version: 1,
        metadataOperations: [
          {
            action: "create_folder",
            data: {
              id: folderId,
              ownerUserId: id,
              parentId: rootId,
              name: "foo",
            },
          },
        ],
      },
      steps: [],
      resourceKeys: [`owner:${id}/files/${id}/${folderId}`],
    });
  };

  await expect(prepareCreate(true)).rejects.toMatchObject({
    code: "STORAGE_MUTATION_IN_PROGRESS",
  });
  await expect(prepareCreate(false)).resolves.toMatchObject({
    replayed: false,
  });
});

it("moves several things past a name that differs only in case when the disk ignores case", async () => {
  gate.ignoresCase = true;
  try {
    const owner = await createOwner();
    const target = await createFolder(owner, owner.rootId, "Target");
    const locked = await insert("Folder", {
      ownerUserId: owner.id,
      parentId: owner.rootId,
      name: ".staaash-locked",
      isLockedRoot: true,
    });
    const move = async (destination: { id: string }, items: string[]) => {
      const folders = [];
      for (const name of items) {
        folders.push(await createFolder(owner, owner.rootId, name));
        await mkdir(getStoragePath(`files/${owner.id}/${name}`), {
          recursive: true,
        });
      }
      const { mutationId } = await startBatchMove({
        access: { lockedOpen: true, browser: true },
        ownerUserId: owner.id,
        idempotencyKey: randomUUID(),
        request: {
          destinationFolderId: destination.id,
          items: folders.map(({ id }) => ({ id, kind: "folder" as const })),
          source: "direct",
        },
      });
      await recoverStorageMutations({
        storagePaths: getWorkerStoragePaths(),
        kinds: ["batch_move"],
      });
      return db
        .selectFrom("StorageMutation")
        .select(["status", "resultJson"])
        .where("id", "=", mutationId)
        .executeTakeFirstOrThrow();
    };
    for (const [folder, name] of [
      [target, "Target/Report"],
      [locked, ".staaash-locked/Report"],
    ] as const) {
      await createFolder(owner, folder.id, "Report");
      await mkdir(getStoragePath(`files/${owner.id}/${name}`), {
        recursive: true,
      });
    }

    expect(await move(target, ["REPORT", "Other"])).toMatchObject({
      status: "succeeded",
      resultJson: {
        results: [
          { status: "failed", code: "FOLDER_NAME_CONFLICT" },
          { status: "moved" },
        ],
      },
    });
    expect(await move(locked, ["report"])).toMatchObject({
      status: "succeeded",
      resultJson: { movedCount: 1 },
    });
    expect(
      (
        await db
          .selectFrom("Folder")
          .select("name")
          .where("parentId", "=", locked.id)
          .orderBy("name")
          .execute()
      ).map(({ name }) => name),
    ).toEqual(["Report", "report (1)"]);
  } finally {
    gate.ignoresCase = null;
  }
});
