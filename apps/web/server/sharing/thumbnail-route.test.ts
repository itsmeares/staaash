import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vite-plus/test";

const mocks = vi.hoisted(() => ({
  cookieGet: vi.fn(),
  findReadyDerivative: vi.fn(),
  getSharedNestedFileContent: vi.fn(),
  getStoragePath: vi.fn(),
  getSharedFileContent: vi.fn(),
  assertStorageEntityReadable: vi.fn(),
  queueCardPicture: vi.fn(),
}));

vi.mock("@/server/sharing/chat-media", () => ({
  queueCardPicture: mocks.queueCardPicture,
}));

class TestStorageEntityUnavailableError extends Error {
  readonly code = "STORAGE_RECOVERY_REQUIRED";
  readonly status = 503;
  readonly mutationId = "mutation-1";
}

vi.mock("@/server/storage-read-guard", () => ({
  assertStorageEntityReadable: mocks.assertStorageEntityReadable,
  StorageEntityUnavailableError: TestStorageEntityUnavailableError,
  createStorageEntityUnavailableResponse: (
    error: TestStorageEntityUnavailableError,
  ) =>
    Response.json(
      { error: error.message, code: error.code },
      {
        status: error.status,
        headers: { "X-Storage-Mutation-Id": error.mutationId },
      },
    ),
}));

vi.mock("@staaash/db/media-derivatives", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@staaash/db/media-derivatives")>()),
  findReadyDerivative: mocks.findReadyDerivative,
}));

vi.mock("@/server/storage", () => ({
  getStoragePath: mocks.getStoragePath,
  getStorageRoot: () => "/files",
}));

vi.mock("@/server/sharing/service", () => ({
  sharingService: {
    getSharedNestedFileContent: mocks.getSharedNestedFileContent,
    getSharedFileContent: mocks.getSharedFileContent,
  },
}));

const fixedNow = new Date("2026-05-31T12:00:00.000Z");

const makeFile = () => ({
  id: "file-1",
  ownerUserId: "user-1",
  ownerStorageId: "alice",
  folderId: "folder-1",
  name: "clip.mp4",
  mimeType: "video/mp4",
  sizeBytes: 1024,
  viewerKind: "video",
  deletedAt: null,
  createdAt: fixedNow,
  updatedAt: fixedNow,
});

const makeResolution = (overrides: object = {}) => ({
  file: makeFile(),
  downloadDisabled: false,
  hasPassword: false,
  ...overrides,
});

describe("public share thumbnail route", () => {
  let tempDir = "";
  let thumbPath = "";

  beforeAll(async () => {
    tempDir = await mkdtemp(path.join(os.tmpdir(), "staaash-thumbnail-route-"));
    thumbPath = path.join(tempDir, "thumb.jpg");
    await writeFile(thumbPath, "thumb-bytes", "utf8");
  });

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.cookieGet.mockReturnValue(null);
    mocks.getStoragePath.mockReturnValue(thumbPath);
    mocks.getSharedFileContent.mockResolvedValue(makeResolution());
    mocks.findReadyDerivative.mockResolvedValue({
      storageKey: "derivatives/user-1/file-1/thumb-480.jpg",
      mimeType: "image/jpeg",
      sizeBytes: 11n,
    });
  });

  afterAll(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it.each(["thumbnail", "poster"])(
    "returns the ready thumbnail from /s/token/%s",
    async (action) => {
      const { app } = await import("@/server/http/app");

      const response = await app.request(
        new Request(`http://localhost/s/token/${action}`),
      );

      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toBe("image/jpeg");
      expect(response.headers.get("content-length")).toBe("11");
      expect(response.headers.get("content-disposition")).toMatch(/^inline;/u);
      expect(response.headers.get("x-content-type-options")).toBe("nosniff");
      expect(response.headers.get("content-security-policy")).toBe(
        "sandbox; default-src 'none'; form-action 'none'; base-uri 'none'",
      );
      expect(await response.text()).toBe("thumb-bytes");
    },
  );

  it("returns the ready thumbnail for nested files in folder shares", async () => {
    const { app } = await import("@/server/http/app");
    mocks.getSharedNestedFileContent.mockResolvedValue(makeResolution());

    const response = await app.request(
      new Request("http://localhost/s/token/files/file-1/thumbnail"),
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("image/jpeg");
    expect(mocks.getSharedNestedFileContent).toHaveBeenCalledWith({
      token: "token",
      fileId: "file-1",
      shareAccessCookieValue: null,
    });
  });

  it("returns an uncached 404 when the thumbnail is not ready", async () => {
    const { app } = await import("@/server/http/app");
    mocks.findReadyDerivative.mockResolvedValue(null);

    const response = await app.request(
      new Request("http://localhost/s/token/thumbnail"),
    );

    expect(response.status).toBe(404);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(mocks.queueCardPicture).toHaveBeenCalledWith("file-1");
  });

  it("refuses a locked share before reading its thumbnail", async () => {
    const { app } = await import("@/server/http/app");
    const { ShareError } = await import("@/server/sharing/errors");
    mocks.getSharedFileContent.mockRejectedValue(
      new ShareError("SHARE_PASSWORD_REQUIRED"),
    );

    const response = await app.request(
      new Request("http://localhost/s/token/thumbnail"),
    );

    expect(response.status).toBe(404);
    expect(mocks.findReadyDerivative).not.toHaveBeenCalled();
  });

  it("returns fail-closed recovery state for a blocked source file", async () => {
    const { app } = await import("@/server/http/app");
    mocks.assertStorageEntityReadable.mockRejectedValueOnce(
      new TestStorageEntityUnavailableError("blocked"),
    );

    const response = await app.request(
      new Request("http://localhost/s/token/thumbnail"),
    );

    expect(response.status).toBe(503);
    expect(response.headers.get("X-Storage-Mutation-Id")).toBe("mutation-1");
    expect(mocks.findReadyDerivative).not.toHaveBeenCalled();
  });
});
