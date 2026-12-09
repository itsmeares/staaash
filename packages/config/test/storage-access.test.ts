import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { describeStorageAccessError } from "../src/storage-access.js";

const denied = Object.assign(
  new Error("EACCES: permission denied, open '/data/files/tmp/a'"),
  {
    code: "EACCES",
  },
);

describe("describeStorageAccessError", () => {
  afterEach(() => vi.restoreAllMocks());

  it("keeps the error and names the user and the chown for a wrong owner", () => {
    vi.spyOn(process, "getuid").mockReturnValue(1234);
    vi.spyOn(process, "getgid").mockReturnValue(5678);
    expect(describeStorageAccessError(denied)).toBe(
      "EACCES: permission denied, open '/data/files/tmp/a'. Staaash runs as user 1234:5678. If another user owns the files folder, give it to this one: sudo chown -R 1234:5678 <your UPLOAD_LOCATION folder>",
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
