import { describe, expect, it } from "vite-plus/test";

import {
  buildSafeRenamedFileName,
  maxFilesystemComponentBytes,
} from "./file-names";

describe("buildSafeRenamedFileName", () => {
  it("numbers a taken name before its extension, or after a folder's name", () => {
    expect(buildSafeRenamedFileName("Photo.JPG", ["photo.jpg"])).toBe(
      "Photo (1).JPG",
    );
    expect(
      buildSafeRenamedFileName("v1.2", ["v1.2", "v1.2 (1)"], {
        keepExtension: false,
      }),
    ).toBe("v1.2 (2)");
  });

  it("still fits on disk when the name or its extension is very long", () => {
    for (const name of [`${"é".repeat(125)}.txt`, `a.${"x".repeat(253)}`]) {
      const renamed = buildSafeRenamedFileName(name, [name]);
      expect(renamed).not.toBe(name);
      expect(renamed).toContain(" (1)");
      expect(Buffer.byteLength(renamed)).toBeLessThanOrEqual(
        maxFilesystemComponentBytes,
      );
    }
  });
});
