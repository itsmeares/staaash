import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { describeStorageAccessError } from "../src/storage-access.js";

const denied = Object.assign(new Error("EACCES: permission denied"), {
  code: "EACCES",
});

describe("describeStorageAccessError", () => {
  afterEach(() => vi.restoreAllMocks());

  it("names the user and the chown that fixes the folder", () => {
    vi.spyOn(process, "getuid").mockReturnValue(1234);
    vi.spyOn(process, "getgid").mockReturnValue(5678);
    expect(describeStorageAccessError(denied)).toBe(
      "Staaash runs as user 1234:5678 and cannot write to its files folder. Give that user the folder and everything in it: sudo chown -R 1234:5678 <your UPLOAD_LOCATION folder>",
    );
  });

  it("leaves root and other errors alone", () => {
    vi.spyOn(process, "getuid").mockReturnValue(0);
    expect(describeStorageAccessError(denied)).toBeNull();
    vi.spyOn(process, "getuid").mockReturnValue(1234);
    expect(
      describeStorageAccessError(
        Object.assign(new Error(), { code: "ENOSPC" }),
      ),
    ).toBeNull();
    expect(describeStorageAccessError(null)).toBeNull();
  });
});
