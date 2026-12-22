import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { app } from "@/server/http/app";

import { getRequestSession } from "@/server/auth/guards";

const mocks = vi.hoisted(() => ({
  prepare: vi.fn(),
  hash: vi.fn(),
  listRecent: vi.fn(),
  fileFindMany: vi.fn(),
  folderFindMany: vi.fn(),
  subtreeIds: vi.fn(),
}));

vi.mock("@staaash/db/folder-tree", () => ({
  readFolderSubtreeIds: mocks.subtreeIds,
}));

vi.mock("@/server/durable-storage-mutation", () => ({
  hashDurableStorageRequest: mocks.hash,
  prepareDurableStorageMutationParent: mocks.prepare,
}));

vi.mock("@staaash/db/client", async (importOriginal) => {
  const original = await importOriginal<typeof import("@staaash/db/client")>();
  const { fakePool } = await import("@/server/fake-pool.test-helper");
  const db = original.createDb(
    fakePool({
      // Nothing in these moves is in Locked.
      File: (query) => (query.includes("locked") ? [] : mocks.fileFindMany()),
      Folder: (query) =>
        query.includes("locked") ? [] : mocks.folderFindMany(),
    }),
  );
  return { ...original, getDb: () => db };
});

vi.mock("@staaash/db/storage-mutations", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@staaash/db/storage-mutations")>()),
  listRecentBatchMoveMutations: mocks.listRecent,
}));

vi.mock("@/server/auth/guards", () => ({
  getRequestSession: vi.fn(),
}));

const request = (body: unknown, origin = "http://localhost:3000") =>
  new Request("http://localhost:3000/api/files/move", {
    method: "POST",
    headers: {
      accept: "application/json",
      "content-type": "application/json",
      "idempotency-key": "move-request-1",
      host: "localhost:3000",
      origin,
    },
    body: JSON.stringify(body),
  });

describe("batch move route", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getRequestSession).mockResolvedValue({
      user: { id: "user-1", role: "owner" },
    } as Awaited<ReturnType<typeof getRequestSession>>);
    mocks.hash.mockImplementation((value: unknown) => JSON.stringify(value));
    mocks.fileFindMany.mockResolvedValue([
      { id: "file-1", storageRevision: 4 },
    ]);
    mocks.folderFindMany.mockResolvedValue([
      { id: "folder-1", storageRevision: 2 },
      { id: "folder-destination", storageRevision: 7 },
    ]);
    mocks.subtreeIds.mockResolvedValue([{ id: "folder-1" }]);
    mocks.prepare.mockResolvedValue({
      mutation: {
        id: "batch-parent-1",
        kind: "batch_move",
        parentId: null,
        ownerUserId: "user-1",
        status: "prepared",
        resultJson: { children: [] },
      },
      replayed: false,
    });
  });

  it("queues a move and records the affected items", async () => {
    const response = await app.request(
      request({
        destinationFolderId: "folder-destination",
        items: [
          { id: "folder-1", kind: "folder" },
          { id: "file-1", kind: "file" },
        ],
      }),
    );

    expect(response.status).toBe(202);
    await expect(response.json()).resolves.toEqual({
      operationId: "batch-parent-1",
      status: "queued",
    });
    expect(response.headers.get("X-Storage-Mutation-Id")).toBe(
      "batch-parent-1",
    );
    expect(mocks.prepare).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "batch_move",
        ownerUserId: "user-1",
        resourceKeys: [],
        entities: [
          {
            entityType: "file",
            entityId: "file-1",
            preRevision: 4,
            postRevision: 4,
          },
          {
            entityType: "folder",
            entityId: "folder-1",
            preRevision: 2,
            postRevision: 2,
          },
          {
            entityType: "folder",
            entityId: "folder-destination",
            preRevision: 7,
            postRevision: 7,
          },
        ],
      }),
      { allowInProgress: true },
    );
  });

  it("accepts a select-all of a large folder and rejects an oversized body", async () => {
    const items = Array.from({ length: 100_000 }, (_, i) => ({
      id: `file-${i}`,
      kind: "file",
    }));
    const accepted = await app.request(
      request({ destinationFolderId: "folder-destination", items }),
    );
    expect(accepted.status).toBe(202);
    expect(mocks.prepare.mock.calls[0]![0].intentJson.items).toHaveLength(
      100_000,
    );

    const rejected = await app.request(
      request({
        destinationFolderId: "folder-destination",
        items: [{ id: "x".repeat(17 * 1024 * 1024), kind: "file" }],
      }),
    );
    expect(rejected.status).toBe(413);
    expect(mocks.prepare).toHaveBeenCalledTimes(1);
  });

  it("lists only the signed-in owner's recoverable move state", async () => {
    mocks.listRecent.mockResolvedValue([
      {
        id: "batch-parent-1",
        kind: "batch_move",
        status: "running",
        intentJson: {
          items: [{ id: "file-1", kind: "file" }],
          destinationFolderId: "folder-destination",
        },
        resultJson: { children: [] },
      },
    ]);

    const response = await app.request(
      new Request("http://localhost:3000/api/files/move", {
        headers: {
          accept: "application/json",
          host: "localhost:3000",
          origin: "http://localhost:3000",
        },
      }),
    );

    expect(response.status).toBe(200);
    expect(mocks.listRecent).toHaveBeenCalledWith({
      ownerUserId: "user-1",
    });
    await expect(response.json()).resolves.toMatchObject([
      {
        operationId: "batch-parent-1",
        status: "running",
        items: [{ id: "file-1", kind: "file" }],
        destinationFolderId: "folder-destination",
      },
    ]);
  });

  it("guards nested folders and files during a folder move", async () => {
    mocks.subtreeIds.mockResolvedValue([
      { id: "folder-1" },
      { id: "folder-child" },
    ]);
    mocks.folderFindMany.mockResolvedValue([
      {
        id: "folder-1",
        parentId: "folder-root",
        deletedAt: null,
        storageRevision: 2,
      },
      {
        id: "folder-child",
        parentId: "folder-1",
        deletedAt: null,
        storageRevision: 3,
      },
    ]);
    mocks.fileFindMany.mockResolvedValue([
      { id: "file-child", storageRevision: 5 },
    ]);

    await app.request(
      request({
        destinationFolderId: "folder-destination",
        items: [{ id: "folder-1", kind: "folder" }],
      }),
    );

    expect(mocks.prepare).toHaveBeenCalledWith(
      expect.objectContaining({
        entities: expect.arrayContaining([
          {
            entityType: "file",
            entityId: "file-child",
            preRevision: 5,
            postRevision: 5,
          },
          {
            entityType: "folder",
            entityId: "folder-1",
            preRevision: 2,
            postRevision: 2,
          },
          {
            entityType: "folder",
            entityId: "folder-child",
            preRevision: 3,
            postRevision: 3,
          },
        ]),
      }),
      { allowInProgress: true },
    );
  });

  it("returns the saved result when the same move is replayed", async () => {
    mocks.prepare.mockResolvedValueOnce({
      mutation: {
        id: "batch-parent-1",
        kind: "batch_move",
        parentId: null,
        ownerUserId: "user-1",
        status: "succeeded",
        resultJson: {
          movedCount: 1,
          failedCount: 0,
          results: [{ id: "file-1", kind: "file", status: "moved" }],
        },
      },
      replayed: true,
    });

    const response = await app.request(
      request({
        destinationFolderId: "folder-destination",
        items: [{ id: "file-1", kind: "file" }],
      }),
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      operationId: "batch-parent-1",
      status: "succeeded",
      response: {
        movedCount: 1,
        failedCount: 0,
        results: [{ id: "file-1", kind: "file", status: "moved" }],
      },
    });
  });

  it("rejects malformed and cross-origin requests", async () => {
    const malformed = await app.request(
      request({ destinationFolderId: "", items: [] }),
    );
    expect(malformed.status).toBe(400);

    const crossOrigin = await app.request(
      request(
        {
          destinationFolderId: "folder-destination",
          items: [{ id: "file-1", kind: "file" }],
        },
        "https://evil.example",
      ),
    );
    expect(crossOrigin.status).toBe(403);
    expect(mocks.prepare).not.toHaveBeenCalled();
  });
});
