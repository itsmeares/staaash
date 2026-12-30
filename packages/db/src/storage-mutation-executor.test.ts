import { createHash } from "node:crypto";
import os from "node:os";
import path from "node:path";
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  rm,
  writeFile,
} from "node:fs/promises";

import { afterEach, describe, expect, it, vi } from "vite-plus/test";

const flushed = vi.hoisted(() => [] as string[]);
const opening = vi.hoisted(() => ({ hold: null as Promise<void> | null }));

vi.mock("node:fs/promises", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...original,
    open: async (...args: Parameters<typeof original.open>) => {
      await opening.hold;
      const handle = await original.open(...args);
      if (args[1] !== "r" && args[1] !== "r+") return handle;
      return {
        close: () => handle.close(),
        sync: async () => {
          flushed.push(String(args[0]));
        },
      };
    },
  };
});

import {
  assertStorageFilesystemSupported,
  assertStorageFilesystemWasSupported,
  calculateCapturedTreeManifestDigest,
  StorageFilesystemUnsupportedError,
  syncDirectory,
} from "./storage-mutation-executor";

describe("storage tree manifests", () => {
  it("does not confuse record separators inside logical paths", () => {
    const checksum = createHash("sha256").update("x").digest("hex");

    const digest = calculateCapturedTreeManifestDigest([
      {
        kind: "directory",
        relativeKey: `x\nF y 1 ${checksum}`,
      },
    ]);

    expect(digest).toMatch(/^v2:/);
    expect(digest).not.toBe(
      calculateCapturedTreeManifestDigest([
        { kind: "directory", relativeKey: "x" },
        {
          kind: "file",
          relativeKey: "y",
          sizeBytes: 1n,
          checksum,
        },
      ]),
    );
  });
});

describe("storage filesystem capability cache", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("re-probes successful roots after the cache TTL and evicts failures", async () => {
    const filesRoot = await mkdtemp(
      path.join(os.tmpdir(), "staaash-storage-capability-"),
    );
    const capabilityRoot = path.join(filesRoot, "tmp", "capability");
    // Windows and macOS disks ignore letter case by default.
    const supported = {
      ignoresCase: ["win32", "darwin"].includes(process.platform),
      hardLinks: true,
      // Windows itself refuses them; macOS and Linux disks keep them.
      windowsUnsafeNames: process.platform !== "win32",
    };

    await expect(assertStorageFilesystemSupported(filesRoot)).resolves.toEqual(
      supported,
    );
    await expect(readdir(capabilityRoot)).resolves.toEqual([]);
    await rm(capabilityRoot, { recursive: true });
    await writeFile(capabilityRoot, "not-a-directory", "utf8");

    await expect(assertStorageFilesystemSupported(filesRoot)).resolves.toEqual(
      supported,
    );

    vi.useFakeTimers();
    vi.setSystemTime(Date.now() + 60_001);
    await expect(
      assertStorageFilesystemWasSupported(filesRoot),
    ).resolves.toEqual(supported);
    await expect(
      assertStorageFilesystemSupported(filesRoot),
    ).rejects.toBeInstanceOf(StorageFilesystemUnsupportedError);
    await expect(
      assertStorageFilesystemWasSupported(filesRoot),
    ).rejects.toBeInstanceOf(StorageFilesystemUnsupportedError);

    await rm(capabilityRoot);
    await expect(assertStorageFilesystemSupported(filesRoot)).resolves.toEqual(
      supported,
    );
    await rm(filesRoot, { recursive: true, force: true });
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "keeps a permission error as one, so the chown fix can be shown",
    async () => {
      const filesRoot = await mkdtemp(
        path.join(os.tmpdir(), "staaash-storage-denied-"),
      );
      const capabilityRoot = path.join(filesRoot, "tmp", "capability");
      await mkdir(capabilityRoot, { recursive: true });
      await chmod(capabilityRoot, 0o555);

      await expect(
        assertStorageFilesystemSupported(filesRoot),
      ).rejects.toMatchObject({ code: "EACCES" });
      await chmod(capabilityRoot, 0o755);
      await rm(filesRoot, { recursive: true, force: true });
    },
  );
});

describe("directory flushes", () => {
  const flushesOf = (directory: string) =>
    flushed.filter((entry) => entry === directory).length;

  it("shares one flush among callers that arrive before it starts", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "staaash-flush-"));
    try {
      await Promise.all([
        syncDirectory(directory),
        syncDirectory(directory),
        syncDirectory(directory),
      ]);
      expect(flushesOf(directory)).toBe(1);
    } finally {
      await rm(directory, { recursive: true });
    }
  });

  it("shares a flush with a caller that arrives while the folder opens", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "staaash-flush-"));
    const { promise, resolve: release } = Promise.withResolvers<void>();
    opening.hold = promise;
    try {
      const first = syncDirectory(directory);
      await new Promise((resolve) => setTimeout(resolve, 0));
      const second = syncDirectory(directory);
      release();
      await Promise.all([first, second]);
      expect(flushesOf(directory)).toBe(1);
    } finally {
      opening.hold = null;
      await rm(directory, { recursive: true });
    }
  });

  it("flushes again for a caller that arrives after a flush started", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "staaash-flush-"));
    try {
      const first = syncDirectory(directory);
      await vi.waitFor(() => expect(flushesOf(directory)).toBe(1));
      await Promise.all([first, syncDirectory(directory)]);
      await syncDirectory(directory);
      expect(flushesOf(directory)).toBe(3);
    } finally {
      await rm(directory, { recursive: true });
    }
  });
});
