import path from "node:path";

import { describe, expect, it } from "vite-plus/test";

import {
  assertStorageKeysFit,
  buildFileStorageKey,
  buildFolderStorageKey,
  buildIsolatedTrashStorageKey,
  keepWindowsUnsafeNames,
  normalizeFileName,
  normalizeFolderName,
} from "@/server/files/storage-layout";

import type { FolderSummary } from "./types";

const filesRoot: FolderSummary = {
  id: "root",
  ownerUserId: "user-1",
  ownerStorageId: "johnsmith",
  parentId: null,
  name: "Files",
  isFilesRoot: true,
  isLockedRoot: false,
  locked: false,
  deletedAt: null,
  createdAt: new Date("2026-03-31T12:00:00.000Z"),
  updatedAt: new Date("2026-03-31T12:00:00.000Z"),
  modifiedAt: new Date("2026-03-31T12:00:00.000Z"),
};

const photosFolder: FolderSummary = {
  id: "photos",
  ownerUserId: "user-1",
  ownerStorageId: "johnsmith",
  parentId: "root",
  name: "Photos",
  isFilesRoot: false,
  isLockedRoot: false,
  locked: false,
  deletedAt: null,
  createdAt: new Date("2026-03-31T12:00:00.000Z"),
  updatedAt: new Date("2026-03-31T12:00:00.000Z"),
  modifiedAt: new Date("2026-03-31T12:00:00.000Z"),
};

const tripsFolder: FolderSummary = {
  id: "trips",
  ownerUserId: "user-1",
  ownerStorageId: "johnsmith",
  parentId: "photos",
  name: "Trips",
  isFilesRoot: false,
  isLockedRoot: false,
  locked: false,
  deletedAt: null,
  createdAt: new Date("2026-03-31T12:00:00.000Z"),
  updatedAt: new Date("2026-03-31T12:00:00.000Z"),
  modifiedAt: new Date("2026-03-31T12:00:00.000Z"),
};

const folderMap = new Map([
  [filesRoot.id, filesRoot],
  [photosFolder.id, photosFolder],
  [tripsFolder.id, tripsFolder],
]);

const expectFilesError = (callback: () => unknown, code: string) => {
  try {
    callback();
  } catch (error) {
    expect(error).toMatchObject({ code });
    return;
  }

  throw new Error(`Expected FilesError ${code} to be thrown.`);
};

describe("files storage layout", () => {
  it("preserves exact valid file and folder names", () => {
    expect(normalizeFolderName("Photos")).toBe("Photos");
    expect(normalizeFileName("my-photo.jpg")).toBe("my-photo.jpg");
  });

  it("rejects invalid Windows path characters", () => {
    expectFilesError(
      () => normalizeFolderName("Trips:Paris"),
      "FOLDER_NAME_INVALID_CHARACTER",
    );
    expectFilesError(
      () => normalizeFileName("my?photo.jpg"),
      "FILE_NAME_INVALID_CHARACTER",
    );
  });

  it.each(["\u0000name", "bad\u0000name", "name\u0000"])(
    "rejects NUL in %j before a path is built",
    (name) => {
      expectFilesError(
        () => normalizeFileName(name),
        "FILE_NAME_INVALID_CHARACTER",
      );
      expectFilesError(
        () => normalizeFolderName(name),
        "FOLDER_NAME_INVALID_CHARACTER",
      );
    },
  );

  it("returns required-name errors at untyped request boundaries", () => {
    expectFilesError(
      () => normalizeFileName(undefined as unknown as string),
      "FILE_NAME_REQUIRED",
    );
    expectFilesError(
      () => normalizeFolderName(undefined as unknown as string),
      "FOLDER_NAME_REQUIRED",
    );
    expect(normalizeFileName("résumé-日本語.txt")).toBe("résumé-日本語.txt");
  });

  it("rejects reserved Windows device names and trailing dots", () => {
    expectFilesError(() => normalizeFolderName("CON"), "FOLDER_NAME_RESERVED");
    expectFilesError(
      () => normalizeFileName("photo.jpg."),
      "FILE_NAME_TRAILING_SPACE_OR_DOT",
    );
  });

  it("keeps names Windows refuses once the disk holds them", () => {
    keepWindowsUnsafeNames(true);
    try {
      expect(normalizeFileName("a:b.txt")).toBe("a:b.txt");
      expect(normalizeFolderName("aux")).toBe("aux");
      expect(normalizeFileName("notes.")).toBe("notes.");
      expectFilesError(
        () => normalizeFileName("a/b"),
        "FILE_NAME_INVALID_CHARACTER",
      );
      expectFilesError(
        () => normalizeFolderName(".staaash-locked"),
        "FOLDER_NAME_RESERVED",
      );
    } finally {
      keepWindowsUnsafeNames(false);
    }
  });

  it("builds visible active and hidden trash keys from folder ancestry", () => {
    expect(
      buildFolderStorageKey({
        folder: tripsFolder,
        folderMap,
        filesRoot,
        trashed: false,
      }),
    ).toBe("files/johnsmith/Photos/Trips");

    expect(
      buildFileStorageKey({
        file: {
          ownerStorageId: "johnsmith",
          folderId: "trips",
          name: "my-photo.jpg",
        },
        folderMap,
        filesRoot,
        trashed: false,
      }),
    ).toBe("files/johnsmith/Photos/Trips/my-photo.jpg");

    expect(
      buildFileStorageKey({
        file: {
          ownerStorageId: "johnsmith",
          folderId: "trips",
          name: "my-photo.jpg",
        },
        folderMap,
        filesRoot,
        trashed: true,
      }),
    ).toBe(".trash/johnsmith/Photos/Trips/my-photo.jpg");
  });

  it("keeps isolated trash components within UTF-8 filesystem limits", () => {
    const key = buildIsolatedTrashStorageKey({
      ownerStorageId: "johnsmith",
      kind: "file",
      name: `${"é".repeat(125)}.txt`,
      deletedAt: new Date("2026-07-30T12:34:56.789Z"),
      trashEntryId: "ffffffff-ffff-ffff-ffff-ffffffffffff",
    });
    const component = path.posix.basename(key);

    expect(Buffer.byteLength(component)).toBeLessThanOrEqual(255);
    expect(component).toMatch(/\.txt \(\d+\)$/);
    expect(component).not.toContain("�");
  });

  it("rejects names longer than 255 UTF-8 bytes, not characters", () => {
    // 104 characters but 304 bytes.
    const multibyte = `${"東京".repeat(50)}.txt`;
    expect(() => normalizeFileName(multibyte)).toThrow(
      expect.objectContaining({ code: "FILE_NAME_TOO_LONG", status: 400 }),
    );
    expect(() => normalizeFolderName("a".repeat(256))).toThrow(
      expect.objectContaining({ code: "FOLDER_NAME_TOO_LONG" }),
    );
    expect(normalizeFileName(`${"a".repeat(251)}.txt`)).toHaveLength(255);
  });

  it("rejects storage keys whose absolute path exceeds PATH_MAX", () => {
    const deep = `files/johnsmith/${Array.from({ length: 21 }, () =>
      "a".repeat(200),
    ).join("/")}`;
    expect(() => assertStorageKeysFit([deep])).toThrow(
      expect.objectContaining({ code: "STORAGE_PATH_TOO_LONG", status: 400 }),
    );
    expect(() =>
      assertStorageKeysFit([deep.split("/").slice(0, 12).join("/")]),
    ).not.toThrow();
  });
});
