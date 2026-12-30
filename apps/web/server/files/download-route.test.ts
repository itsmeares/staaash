import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vite-plus/test";

const getRequestSession = vi.fn();
const findFileById = vi.fn();
const markFileStorageMissing = vi.fn();
const recordFileAccessBestEffort = vi.fn();
const getStoragePath = vi.fn();

vi.mock("@/server/storage-read-guard", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/storage-read-guard")>()),
  assertStorageEntityReadable: vi.fn(async () => undefined),
  StorageEntityUnavailableError: class StorageEntityUnavailableError extends Error {
    mutationId = "mutation-test";
    status = 503;
  },
}));

vi.mock("@/server/auth/guards", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/auth/guards")>()),
  getRequestSession,
}));

vi.mock("@/server/files/repository", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/files/repository")>()),
  filesRepository: {
    findFileById,
    markFileStorageMissing,
  },
}));

vi.mock("@/server/retrieval/recent-tracking", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("@/server/retrieval/recent-tracking")
  >()),
  recordFileAccessBestEffort,
}));

vi.mock("@/server/storage", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/storage")>()),
  getStoragePath,
}));

const { app } = await import("@/server/http/app");

const makeFile = (overrides: { ownerUserId?: string } = {}) => ({
  id: "file-1",
  ownerUserId: "alice",
  ownerStorageId: "alice",
  folderId: null,
  name: "notes.txt",
  mimeType: "text/plain",
  sizeBytes: 11,
  deletedAt: null,
  createdAt: new Date("2026-04-02T12:00:00.000Z"),
  updatedAt: new Date("2026-04-02T12:00:00.000Z"),
  storageKey: "files/alice/notes.txt",
  storageStatus: "available" as const,
  storageCheckedAt: null,
  storageMissingAt: null,
  storageDamagedAt: null,
  contentChecksum: null,
  viewerKind: null,
  ...overrides,
});

const session = (id: string) => ({ user: { id, role: "member" } });
const download = () => app.request("/api/files/files/file-1/download");

describe("private file download route", () => {
  let tempDir = "";
  let tempFilePath = "";

  beforeAll(async () => {
    tempDir = await mkdtemp(path.join(os.tmpdir(), "staaash-download-test-"));
    tempFilePath = path.join(tempDir, "notes.txt");
    await writeFile(tempFilePath, "hello world", "utf8");
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  afterAll(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it("requires authentication", async () => {
    getRequestSession.mockResolvedValueOnce(null);

    const response = await app.request("/api/files/files/file-1/download", {
      headers: { accept: "text/html" },
    });

    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toContain(
      "/?next=%2Fapi%2Ffiles%2Ffiles%2Ffile-1%2Fdownload",
    );
    expect(recordFileAccessBestEffort).not.toHaveBeenCalled();
  });

  it("denies unauthorized access without recording recents", async () => {
    getRequestSession.mockResolvedValueOnce(session("bob"));
    findFileById.mockResolvedValueOnce(makeFile({ ownerUserId: "alice" }));

    const response = await download();

    // Someone else's file looks the same as a missing one.
    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toMatchObject({
      code: "FILE_NOT_FOUND",
    });
    expect(recordFileAccessBestEffort).not.toHaveBeenCalled();
  });

  it("returns attachment headers and records access after authorization", async () => {
    getRequestSession.mockResolvedValueOnce(session("alice"));
    findFileById
      .mockResolvedValueOnce(makeFile())
      .mockResolvedValueOnce(makeFile());
    getStoragePath.mockReturnValueOnce(tempFilePath);
    recordFileAccessBestEffort.mockResolvedValueOnce(undefined);

    const response = await download();

    expect(response.status).toBe(200);
    expect(response.headers.get("content-disposition")).toBe(
      "attachment; filename*=UTF-8''notes.txt",
    );
    expect(response.headers.get("content-type")).toBe("text/plain");
    expect(response.headers.get("content-length")).toBe("11");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(await response.text()).toBe("hello world");
    expect(recordFileAccessBestEffort).toHaveBeenCalledWith({
      actorUserId: "alice",
      fileId: "file-1",
      action: "downloaded",
    });
  });

  it("does not record a recent row when the storage object cannot be opened", async () => {
    getRequestSession.mockResolvedValueOnce(session("alice"));
    findFileById.mockResolvedValueOnce(makeFile());
    markFileStorageMissing.mockResolvedValueOnce(true);
    getStoragePath.mockReturnValueOnce(path.join(tempDir, "gone.txt"));

    const response = await download();

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({
      code: "FILE_CONTENT_MISSING",
    });
    expect(markFileStorageMissing).toHaveBeenCalledWith("file-1", 0);
    expect(recordFileAccessBestEffort).not.toHaveBeenCalled();
  });

  it("sends nothing when another file took the path while it was opening", async () => {
    getRequestSession.mockResolvedValueOnce(session("alice"));
    findFileById
      .mockResolvedValueOnce(makeFile())
      .mockResolvedValueOnce({ ...makeFile(), storageRevision: 1 });
    getStoragePath.mockReturnValueOnce(tempFilePath);

    const response = await download();

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({
      code: "STORAGE_ITEM_CHANGED",
    });
    expect(recordFileAccessBestEffort).not.toHaveBeenCalled();
  });

  it("does not call a file missing when it moved while it was opening", async () => {
    getRequestSession.mockResolvedValueOnce(session("alice"));
    findFileById.mockResolvedValueOnce(makeFile());
    markFileStorageMissing.mockResolvedValueOnce(false);
    getStoragePath.mockReturnValueOnce(path.join(tempDir, "gone.txt"));

    const response = await download();

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({
      code: "STORAGE_ITEM_CHANGED",
    });
  });
});
