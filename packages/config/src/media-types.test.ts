import { describe, expect, it } from "vite-plus/test";
import {
  canHaveThumbnail,
  photoPreviewSource,
  resolveUploadMimeType,
  resolveViewerKind,
} from "./media-types.js";

describe("upload type from the file name", () => {
  it.each([
    ["Photo.PNG", "application/octet-stream", "image/png"],
    ["clip.mp4", "application/octet-stream", "video/mp4"],
    ["clip.mov", "", "video/quicktime"],
    ["song.mp3", "application/octet-stream", "audio/mpeg"],
    ["scan.pdf", "application/octet-stream", "application/pdf"],
    ["notes.txt", "application/octet-stream", "text/plain"],
    [
      "Budget.xlsx",
      "",
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    ],
    ["export.tsv", "application/octet-stream", "text/tab-separated-values"],
    ["clip.mp4", "video/webm", "video/webm"],
    ["page.html", "application/octet-stream", "application/octet-stream"],
    ["logo.svg", "application/octet-stream", "application/octet-stream"],
    ["archive.png.zip", "", "application/octet-stream"],
    ["png", "", "application/octet-stream"],
  ])("stores %s sent as %j as %s", (name, mime, expected) => {
    expect(resolveUploadMimeType(mime, name)).toBe(expected);
  });
});

describe("HEIC recognition", () => {
  it.each([
    ["photo.HEIC", "", "image/heic"],
    ["photo.heif", "application/octet-stream", "image/heif"],
    ["photo.HeIc", " APPLICATION/OCTET-STREAM; charset=binary", "image/heic"],
    ["photo.heic", "image/jpeg", "image/jpeg"],
    ["photo.heic", "application/pdf", "application/pdf"],
    ["photo.jpg", "", "image/jpeg"],
    ["file.constructor", "", "application/octet-stream"],
    ["heic", "", "application/octet-stream"],
    ["heif", "application/octet-stream", "application/octet-stream"],
  ])("stores the upload type for %s and %s", (name, mime, expected) => {
    expect(resolveUploadMimeType(mime, name)).toBe(expected);
  });

  it.each([
    ["photo.HEIC", "application/octet-stream"],
    ["photo.heif", ""],
    ["photo.bin", " IMAGE/HEIC; charset=binary "],
    ["photo.bin", "image/heif-sequence"],
  ])("recognizes old photos without rewriting %s", (name, mimeType) => {
    expect(resolveViewerKind(mimeType, name)).toBe("image");
    expect(canHaveThumbnail(mimeType, name)).toBe(true);
    expect(photoPreviewSource({ mimeType, name })).toBe("heic");
  });

  it("preserves declared viewer types and rejects active SVG thumbnails", () => {
    expect(resolveViewerKind("application/pdf", "photo.heic")).toBe("pdf");
    expect(resolveViewerKind("text/plain", "photo.heic")).toBe("text");
    expect(resolveViewerKind("application/octet-stream", "heic")).toBeNull();
    expect(
      canHaveThumbnail(" IMAGE/SVG+XML; charset=utf-8 ", "photo.svg"),
    ).toBe(false);
  });

  it.each([
    ["app.cfg", "application/octet-stream"],
    ["Settings.INI", ""],
    ["data.json", "application/json"],
    ["feed.xml", "application/xml"],
    ["compose.yml", "application/x-yaml"],
    [".env", ""],
    ["notes.txt", "application/octet-stream"],
  ])("opens %s as text by its name", (name, mimeType) => {
    expect(resolveViewerKind(mimeType, name)).toBe("text");
  });

  it("keeps a declared viewer type over a text name", () => {
    expect(resolveViewerKind("image/svg+xml", "icon.xml")).toBe("image");
    expect(resolveViewerKind("application/pdf", "report.txt")).toBe("pdf");
    expect(resolveViewerKind("application/octet-stream", "app.exe")).toBeNull();
  });

  it.each(["image/jpeg", "image/png", "image/svg+xml", "application/pdf"])(
    "does not decode declared %s bytes as HEIC based on the name",
    (mimeType) => {
      expect(photoPreviewSource({ mimeType, name: "photo.heic" })).toBeNull();
    },
  );
});

describe("RAW and TIFF recognition", () => {
  it.each([
    ["DSC_0001.NEF", "application/octet-stream"],
    ["DSC00001.arw", ""],
    ["IMG_0001.CR3", "image/x-canon-cr3"],
    ["photo.dng", "image/x-adobe-dng"],
    // Some systems call a DNG a TIFF; it still needs a RAW reader.
    ["photo.dng", "image/tiff"],
    ["DSCF0001.RAF", " IMAGE/X-FUJI-RAF; charset=binary "],
  ])("reads %s sent as %j as a camera RAW photo", (name, mimeType) => {
    expect(photoPreviewSource({ mimeType, name })).toBe("raw");
    expect(resolveViewerKind(mimeType, name)).toBe("image");
    expect(canHaveThumbnail(mimeType, name)).toBe(true);
  });

  it.each([
    ["scan.TIF", "application/octet-stream"],
    ["scan.tiff", ""],
    ["scan.bin", "image/tiff"],
  ])("reads %s sent as %j as a TIFF photo", (name, mimeType) => {
    expect(photoPreviewSource({ mimeType, name })).toBe("tiff");
    expect(resolveViewerKind(mimeType, name)).toBe("image");
  });

  it.each([
    ["DSC_0001.nef", "image/jpeg"],
    ["DSC_0001.nef", "application/pdf"],
    ["notes.raw.txt", "text/plain"],
    ["nef", "application/octet-stream"],
    ["photo.jpg", "image/jpeg"],
  ])("keeps the declared type of %s sent as %j", (name, mimeType) => {
    expect(photoPreviewSource({ mimeType, name })).toBeNull();
  });

  it("stores TIFF uploads with no type as image/tiff", () => {
    expect(resolveUploadMimeType("application/octet-stream", "scan.tif")).toBe(
      "image/tiff",
    );
    expect(resolveUploadMimeType("", "DSC_0001.NEF")).toBe(
      "application/octet-stream",
    );
  });
});

describe("3D print files", () => {
  it.each([
    ["bracket.STL", "application/vnd.ms-pki.stl"],
    ["plate.3mf", "application/octet-stream"],
    ["lamp.glb", "model/gltf-binary"],
    ["scan.obj", ""],
  ])("opens %s sent as %j in the 3D view with a card picture", (name, mime) => {
    expect(resolveViewerKind(mime, name)).toBe("model");
    expect(canHaveThumbnail(mime, name)).toBe(true);
  });

  it("opens G-code stored without a type as text with its saved picture", () => {
    expect(
      resolveUploadMimeType("application/octet-stream", "benchy.gcode"),
    ).toBe("text/x-gcode");
    expect(resolveViewerKind("application/octet-stream", "benchy.gcode")).toBe(
      "text",
    );
    expect(canHaveThumbnail("", "benchy.GCODE")).toBe(true);
    expect(resolveViewerKind("model/gltf+json", "scene.gltf")).toBeNull();
  });

  it("opens office documents in the office viewer, and keeps CSV as text", () => {
    expect(resolveViewerKind("application/octet-stream", "Budget.XLSX")).toBe(
      "office",
    );
    expect(resolveViewerKind("application/msword", "lease.doc")).toBe("office");
    expect(resolveViewerKind("text/csv", "accounts.csv")).toBe("text");
    expect(resolveViewerKind("application/octet-stream", "export.tsv")).toBe(
      "text",
    );
    expect(resolveViewerKind("image/jpeg", "photo.docx")).toBe("image");
  });
});
