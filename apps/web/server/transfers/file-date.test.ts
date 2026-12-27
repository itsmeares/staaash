import { expect, it } from "vite-plus/test";

import { fileDate } from "@/lib/transfers/file-date";

it("sends no date when the browser doesn't know it, and keeps real old ones", () => {
  // What Chrome 133 on Android gives.
  expect(fileDate({ lastModified: -11644473600000 })).toBeNull();
  expect(fileDate({ lastModified: Date.UTC(1965, 4, 6) })).toBe(
    "1965-05-06T00:00:00.000Z",
  );
});
