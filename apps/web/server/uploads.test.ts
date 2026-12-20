import { createHash } from "node:crypto";
import { readdir, readFile, rm } from "node:fs/promises";
import path from "node:path";

import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  createUploadDeadline,
  InvalidMultipartBodyError,
  parseUploadManifest,
  readUploadBody,
  readUploadForm,
  releaseUnadoptedUploads,
  stageUpload,
} from "@/server/uploads";
import { getStorageRoot } from "@/server/storage";
import * as settings from "@/server/settings";

beforeEach(() => vi.restoreAllMocks());

const stageBytes = (size: number) =>
  stageUpload({
    clientKey: "size-check",
    originalName: "file.bin",
    conflictStrategy: "fail",
    file: new File([new Uint8Array(size)], "file.bin"),
  });

describe("saved upload settings", () => {
  it("applies increases and decreases to the next direct upload", async () => {
    const defaults = await settings.getSystemSettings();
    const read = vi.spyOn(settings, "getSystemSettings");
    read.mockResolvedValue({ ...defaults, maxUploadBytes: 10n });
    const first = await stageBytes(10);
    await rm(first.tmpPath);

    read.mockResolvedValue({ ...defaults, maxUploadBytes: 20n });
    const larger = await stageBytes(15);
    await rm(larger.tmpPath);

    read.mockResolvedValue({ ...defaults, maxUploadBytes: 10n });
    const before = await readdir(path.join(getStorageRoot(), "tmp"));
    await expect(stageBytes(15)).rejects.toMatchObject({
      code: "UPLOAD_SIZE_LIMIT_EXCEEDED",
      status: 413,
      message: "This file exceeds the server's 10 B upload limit.",
      details: { maxUploadBytes: "10" },
    });
    expect(await readdir(path.join(getStorageRoot(), "tmp"))).toEqual(before);
  });

  it("keeps a direct upload's size limit while its stream is in progress", async () => {
    const defaults = await settings.getSystemSettings();
    const read = vi
      .spyOn(settings, "getSystemSettings")
      .mockResolvedValue({ ...defaults, maxUploadBytes: 10n });
    const file = new File([new Uint8Array(8)], "file.bin");
    const stream = file.stream.bind(file);
    vi.spyOn(file, "stream").mockImplementation(() => {
      read.mockResolvedValue({ ...defaults, maxUploadBytes: 5n });
      return stream();
    });
    const staged = await stageUpload({
      clientKey: "in-progress",
      originalName: file.name,
      conflictStrategy: "fail",
      file,
    });
    expect(staged.sizeBytes).toBe(8);
    await rm(staged.tmpPath);
    await expect(stageBytes(8)).rejects.toMatchObject({
      code: "UPLOAD_SIZE_LIMIT_EXCEEDED",
      details: { maxUploadBytes: "5" },
    });
  });

  it("uses the saved timeout for each new deadline", async () => {
    const defaults = await settings.getSystemSettings();
    const read = vi.spyOn(settings, "getSystemSettings");
    for (const minutes of [60, 120, 30]) {
      read.mockResolvedValue({ ...defaults, uploadTimeoutMinutes: minutes });
      expect(await createUploadDeadline(1_000)).toBe(1_000 + minutes * 60_000);
    }
  });

  it("stops new uploads and deadlines when settings cannot be read", async () => {
    const first = await stageBytes(1);
    await rm(first.tmpPath);
    const failure = new Error("Settings unavailable");
    vi.spyOn(settings, "getSystemSettings").mockRejectedValue(failure);
    await expect(stageBytes(1)).rejects.toBe(failure);
    await expect(createUploadDeadline()).rejects.toBe(failure);
  });
});

describe("upload guardrails", () => {
  it("rejects a NUL name before reading or staging upload bytes", async () => {
    const file = new File(["payload"], "normal.txt", { type: "text/plain" });
    const stream = vi.spyOn(file, "stream");
    await expect(
      stageUpload({
        clientKey: "nul-name",
        originalName: "bad\u0000name.txt",
        conflictStrategy: "safeRename",
        file,
      }),
    ).rejects.toMatchObject({
      status: 400,
      code: "FILE_NAME_INVALID_CHARACTER",
    });
    expect(stream).not.toHaveBeenCalled();
  });

  it("guesses a generic upload's type from its stored name, not the part name", async () => {
    const staged = await stageUpload({
      clientKey: "blob-part",
      originalName: "photo.png",
      conflictStrategy: "fail",
      file: new File(["fake"], "blob", { type: "application/octet-stream" }),
    });
    expect(staged.mimeType).toBe("image/png");
    await rm(staged.tmpPath, { force: true });
  });

  it("reads a null client time as no time, not 1970", () => {
    const item = (clientModifiedAt: unknown) =>
      parseUploadManifest(
        JSON.stringify([
          { clientKey: "a", originalName: "a.txt", clientModifiedAt },
        ]),
      )[0]!.clientModifiedAt;
    expect(item(null)).toBeNull();
    expect(item(undefined)).toBeUndefined();
    expect(item("2024-08-09T10:11:12.345Z")).toEqual(
      new Date("2024-08-09T10:11:12.345Z"),
    );
  });

  it("times out staged uploads and removes temp files", async () => {
    const tmpRoot = path.join(getStorageRoot(), "tmp");
    const beforeEntries = new Set(await readdir(tmpRoot).catch(() => []));
    const encoder = new TextEncoder();
    const slowFile = {
      type: "text/plain",
      stream: () =>
        new ReadableStream({
          start(controller) {
            setTimeout(() => {
              try {
                controller.enqueue(encoder.encode("delayed upload body"));
                controller.close();
              } catch {
                // The stream may already be closed when the timeout test aborts it.
              }
            }, 50);
          },
        }),
    } as File;

    await expect(
      stageUpload(
        {
          clientKey: "slow-upload",
          originalName: "slow.txt",
          conflictStrategy: "fail",
          file: slowFile,
        },
        Date.now() + 5,
      ),
    ).rejects.toMatchObject({
      code: "UPLOAD_TIMEOUT_EXCEEDED",
      status: 408,
    });

    await expect
      .poll(
        async () => {
          const afterEntries = await readdir(tmpRoot).catch(() => []);
          return afterEntries.filter(
            (entry) => entry.endsWith(".upload") && !beforeEntries.has(entry),
          );
        },
        {
          timeout: 1_000,
          interval: 50,
        },
      )
      .toEqual([]);
  });
});

const stagingEntries = async () =>
  new Set(await readdir(path.join(getStorageRoot(), "tmp")).catch(() => []));
const newStagingEntries = async (before: Set<string>) =>
  [...(await stagingEntries())].filter((entry) => !before.has(entry));

/** A multipart body that arrives in small pieces and notes when it was read to the end. */
const arrivingForm = async (parts: [string, string | File][], cut = 0) => {
  const form = new FormData();
  for (const [name, value] of parts) form.append(name, value);
  const encoded = new Response(form);
  const bytes = new Uint8Array(await encoded.arrayBuffer());
  const body = bytes.subarray(0, bytes.length - cut);
  const state = { readToEnd: false };
  let at = 0;
  const request = new Request("http://localhost/api/files/files", {
    method: "POST",
    headers: { "content-type": encoded.headers.get("content-type")! },
    body: new ReadableStream({
      pull(controller) {
        if (at >= body.length) {
          state.readToEnd = true;
          controller.close();
          return;
        }
        controller.enqueue(body.slice(at, (at += 3)));
      },
    }),
    duplex: "half",
  } as RequestInit);
  return { request, state };
};

describe("streamed upload bodies", () => {
  it("refuses a body that fails while the settings load", async () => {
    const defaults = await settings.getSystemSettings();
    vi.spyOn(settings, "getSystemSettings").mockImplementation(
      () => new Promise((resolve) => setTimeout(() => resolve(defaults), 50)),
    );
    const before = await stagingEntries();
    const request = new Request("http://localhost/content", {
      method: "POST",
      body: new ReadableStream({
        start(controller) {
          setTimeout(() => controller.error(new Error("client left")), 10);
        },
      }),
      duplex: "half",
    } as RequestInit);
    await expect(
      readUploadBody(request, { name: "a.txt", type: "text/plain" }),
    ).rejects.toThrow("client left");
    expect(await newStagingEntries(before)).toEqual([]);
  });
});

describe("streamed upload forms", () => {
  it("writes each file to staging as it arrives, and staging keeps that copy", async () => {
    const before = await stagingEntries();
    const { request } = await arrivingForm([
      ["files", new File(["first"], "a.txt", { type: "text/plain" })],
      ["manifest", "kept"],
      ["manifest", "ignored"],
      ["files", new File(["second!"], "b.bin")],
    ]);
    const form = await readUploadForm(request, Date.now() + 60_000);
    expect(form.fields.get("manifest")).toBe("kept");
    expect(form.files.map(({ name, size }) => [name, size])).toEqual([
      ["a.txt", 5],
      ["b.bin", 7],
    ]);
    expect(await readFile(form.files[0]!.tmpPath, "utf8")).toBe("first");

    const staged = await stageUpload({
      clientKey: "a",
      originalName: "a.txt",
      conflictStrategy: "fail",
      expectedChecksum: createHash("sha256").update("first").digest("hex"),
      file: form.files[0]!,
    });
    expect(staged).toMatchObject({
      tmpPath: form.files[0]!.tmpPath,
      sizeBytes: 5,
      mimeType: "text/plain",
    });

    await releaseUnadoptedUploads(form.files);
    expect(await newStagingEntries(before)).toEqual([
      path.basename(staged.tmpPath),
    ]);
    await rm(staged.tmpPath);
  });

  it("reads the whole request when a file is over the limit, then leaves nothing staged", async () => {
    const defaults = await settings.getSystemSettings();
    vi.spyOn(settings, "getSystemSettings").mockResolvedValue({
      ...defaults,
      maxUploadBytes: 4n,
    });
    const before = await stagingEntries();
    const { request, state } = await arrivingForm([
      ["manifest", "[]"],
      ["files", new File(["ok"], "small.txt")],
      ["files", new File(["far too long"], "large.txt")],
      ["files", new File(["ok"], "after.txt")],
    ]);
    await expect(
      readUploadForm(request, Date.now() + 60_000),
    ).rejects.toMatchObject({ code: "UPLOAD_SIZE_LIMIT_EXCEEDED" });
    expect(state.readToEnd).toBe(true);
    expect(await newStagingEntries(before)).toEqual([]);
  });

  it("refuses a request cut off in the middle of a file and leaves nothing staged", async () => {
    const before = await stagingEntries();
    const { request } = await arrivingForm(
      [
        ["manifest", "[]"],
        ["files", new File(["complete"], "first.txt")],
        ["files", new File(["cut off here"], "second.txt")],
      ],
      30,
    );
    await expect(
      readUploadForm(request, Date.now() + 60_000),
    ).rejects.toBeInstanceOf(InvalidMultipartBodyError);
    expect(await newStagingEntries(before)).toEqual([]);
  });

  it("refuses a request cut off in the middle of a file it skips", async () => {
    const before = await stagingEntries();
    const { request } = await arrivingForm(
      [
        ["files", new File(["complete"], "first.txt")],
        ["other", new File(["cut off here"], "other.txt")],
      ],
      30,
    );
    await expect(
      readUploadForm(request, Date.now() + 60_000),
    ).rejects.toBeInstanceOf(InvalidMultipartBodyError);
    expect(await newStagingEntries(before)).toEqual([]);
  });
});
