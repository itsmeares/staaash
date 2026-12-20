import { describe, expect, it } from "vite-plus/test";
import { announcesChange } from "./live-changes";

describe("preview live changes", () => {
  it("announces successful mutations", () => {
    expect(announcesChange("POST", "/api/files/move", true)).toBe(true);
    expect(announcesChange("DELETE", "/api/files/owner-coast", true)).toBe(
      true,
    );
  });

  it("ignores read-only view requests carried over POST", () => {
    expect(
      announcesChange("POST", "/api/views/files/owner-archive/batch", true),
    ).toBe(false);
    expect(
      announcesChange("POST", "/api/views/files/owner-archive/selection", true),
    ).toBe(false);
    expect(announcesChange("POST", "/api/views/trash/selection", true)).toBe(
      false,
    );
  });

  it("ignores failed and non-API requests", () => {
    expect(announcesChange("POST", "/api/files/move", false)).toBe(false);
    expect(announcesChange("GET", "/api/files", true)).toBe(false);
    expect(announcesChange("POST", "/__ui/scenario", true)).toBe(false);
  });
});
