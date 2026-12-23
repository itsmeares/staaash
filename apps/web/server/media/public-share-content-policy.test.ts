import { describe, expect, it } from "vite-plus/test";

import {
  applyPublicShareContentPolicy,
  getPublicShareResponseMimeType,
  isPublicShareFileNativeViewSafe,
} from "./public-share-content-policy";

const applyPolicy = (mimeType: string, fileName = "fixture.file") =>
  applyPublicShareContentPolicy(
    new Response("fixture-bytes", {
      headers: { "content-type": getPublicShareResponseMimeType(mimeType) },
    }),
    fileName,
  );

describe("public share browser content policy", () => {
  it("normalizes case and valid parameters before exact allowlist matching", () => {
    expect(
      applyPolicy(" ImAgE/JpEg ; charset=UTF-8 ").headers.get("content-type"),
    ).toBe("image/jpeg");
    expect(
      applyPolicy('text/plain; charset="utf-8"').headers.get("content-type"),
    ).toBe("text/plain");
    expect(
      applyPolicy("VIDEO/MP4; codecs=avc1").headers.get("content-disposition"),
    ).toMatch(/^inline;/u);
  });

  it.each([
    "text/html",
    "TEXT/HTML; Charset=UTF-8",
    "application/xhtml+xml",
    "image/svg+xml",
    "ImAgE/SvG+XmL; charset=utf-8",
    "application/xml",
    "text/xml",
    "application/javascript",
    "text/javascript",
    "application/ecmascript",
    "text/ecmascript",
  ])("forces active MIME %s to a non-executable attachment", (mimeType) => {
    const headers = applyPolicy(mimeType, "active file.html").headers;

    expect(headers.get("content-disposition")).toBe(
      "attachment; filename*=UTF-8''active%20file.html",
    );
    expect(headers.get("content-security-policy")).toBe(
      "sandbox; default-src 'none'; form-action 'none'; base-uri 'none'",
    );
    expect(headers.get("content-type")).toBe("application/octet-stream");
    expect(headers.get("x-content-type-options")).toBe("nosniff");
  });

  it.each([
    "",
    "   ",
    "image",
    "/png",
    "image/",
    "image/png; charset",
    "image/png; =utf-8",
    "image/png, text/html",
    "image/png\r\ntext/html",
    "application/x-unknown",
  ])("fails closed for unknown, empty, or malformed MIME %j", (mimeType) => {
    const headers = applyPolicy(mimeType, "unknown.bin").headers;
    expect(headers.get("content-disposition")).toBe(
      "attachment; filename*=UTF-8''unknown.bin",
    );
    expect(headers.get("content-type")).toBe("application/octet-stream");
  });

  it("keeps only the documented exact allowlist inline", () => {
    const safeInlineMimeTypes = [
      "application/pdf",
      "audio/aac",
      "audio/flac",
      "audio/mp4",
      "audio/mpeg",
      "audio/ogg",
      "audio/wav",
      "audio/webm",
      "image/avif",
      "image/bmp",
      "image/gif",
      "image/jpeg",
      "image/png",
      "image/webp",
      "text/plain",
      "video/mp4",
      "video/ogg",
      "video/webm",
    ];

    for (const mimeType of safeInlineMimeTypes) {
      const headers = applyPolicy(mimeType, "safe.file").headers;
      expect(headers.get("content-disposition")).toMatch(/^inline;/u);
      expect(headers.get("content-type")).toBe(mimeType);
      expect(headers.get("content-security-policy")).toBe(
        "sandbox; default-src 'none'; form-action 'none'; base-uri 'none'",
      );
    }
  });

  it.each([
    ["audio/x-m4a", "audio/mp4"],
    ["audio/x-wav", "audio/wav"],
    ["audio/vnd.wave", "audio/wav"],
    ["audio/x-flac", "audio/flac"],
  ])("plays a song uploaded as %s", (mimeType, served) => {
    const headers = applyPolicy(mimeType, "song").headers;
    expect(headers.get("content-disposition")).toMatch(/^inline;/u);
    expect(headers.get("content-type")).toBe(served);
  });

  it("shows RAW, HEIC and TIFF photos only through their saved JPEG", () => {
    for (const [mimeType, name] of [
      ["image/heic", "photo.heic"],
      ["image/heif", "photo.heif"],
      ["image/tiff", "scan.tiff"],
      ["application/octet-stream", "DSC_0001.NEF"],
      ["image/x-sony-arw", "DSC00001.ARW"],
    ]) {
      expect(applyPolicy(mimeType).headers.get("content-disposition")).toMatch(
        /^attachment;/u,
      );
      const file = { mimeType, name, viewerKind: "image" as const };
      expect(isPublicShareFileNativeViewSafe(file)).toBe(false);
      expect(
        isPublicShareFileNativeViewSafe(file, {
          safeInlineMimeType: "image/jpeg",
        }),
      ).toBe(true);
    }

    expect(
      isPublicShareFileNativeViewSafe({
        mimeType: "image/svg+xml",
        name: "active.svg",
        viewerKind: "image",
      }),
    ).toBe(false);
  });
});
