import { describe, expect, it } from "vite-plus/test";

import { toManagedShareView } from "./mutation-response";
import { makeShare } from "./share-link.test-helper";

describe("managed share responses", () => {
  it("exposes only client-safe share state", () => {
    const view = toManagedShareView(
      makeShare(),
      "https://drive.example.com/s/token",
      new Date("2026-07-09T12:00:00.000Z"),
    );

    expect(view).toEqual({
      id: "share-1",
      shareUrl: "https://drive.example.com/s/token",
      hasPassword: true,
      downloadDisabled: false,
      expiresAt: "2099-08-01T12:00:00.000Z",
      revokedAt: null,
      status: "active",
      access: "view",
      label: null,
      uploadTitle: null,
      uploadNote: null,
      senderName: "optional",
      uploadLimitBytes: null,
      receivedFiles: 0,
      receivedBytes: 0,
      lastReceivedAt: null,
    });
    expect(view).not.toHaveProperty("tokenLookupKey");
    expect(view).not.toHaveProperty("tokenHash");
    expect(view).not.toHaveProperty("passwordHash");
  });

  it("represents expired and revoked links without a URL", () => {
    const now = new Date("2026-07-09T12:00:00.000Z");

    expect(
      toManagedShareView(
        makeShare({ expiresAt: new Date("2026-07-08T12:00:00.000Z") }),
        undefined,
        now,
      ),
    ).toMatchObject({ status: "expired" });
    expect(
      toManagedShareView(
        makeShare({ revokedAt: new Date("2026-07-08T12:00:00.000Z") }),
        undefined,
        now,
      ),
    ).toMatchObject({ status: "revoked" });
  });
});
