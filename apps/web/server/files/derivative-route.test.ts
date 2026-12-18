import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({
  findFile: vi.fn(),
  findDerivative: vi.fn(),
  findJob: vi.fn(),
  transaction: vi.fn(),
  getRequestSession: vi.fn(),
  getSystemSettings: vi.fn(),
  scheduleDerivativeGenerate: vi.fn(),
}));

vi.mock("@staaash/db/client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@staaash/db/client")>()),
  getPrisma: () => ({
    file: { findFirst: mocks.findFile },
    mediaDerivative: { findUnique: mocks.findDerivative },
    backgroundJob: { findFirst: mocks.findJob },
    $transaction: mocks.transaction,
  }),
}));

vi.mock("@staaash/db/media-derivatives", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@staaash/db/media-derivatives")>()),
  scheduleDerivativeGenerate: mocks.scheduleDerivativeGenerate,
}));

vi.mock("@/server/auth/guards", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/auth/guards")>()),
  getRequestSession: mocks.getRequestSession,
}));

vi.mock("@/server/settings", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/settings")>()),
  getSystemSettings: mocks.getSystemSettings,
}));

import { app } from "@/server/http/app";

const sameOriginPost = (method = "POST") =>
  new Request("http://localhost:3000/api/files/files/file-1/derivative", {
    method,
    headers: {
      host: "localhost:3000",
      origin: "http://localhost:3000",
    },
  });

const setFile = (
  ownerUserId = "member-1",
  mimeType = "video/mp4",
  originalName = "clip.mp4",
) => {
  mocks.findFile.mockResolvedValueOnce({ ownerUserId, mimeType, originalName });
};

const setSession = (id: string, role: "owner" | "member") => {
  mocks.getRequestSession.mockResolvedValueOnce({
    user: { id, role },
  });
};

describe("private media derivative routes", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.findJob.mockResolvedValue(null);
    mocks.findDerivative.mockResolvedValue(null);
    mocks.transaction.mockImplementation((queries: Promise<unknown>[]) =>
      Promise.all(queries),
    );
    mocks.getSystemSettings.mockResolvedValue({ mediaPreviewEnabled: true });
  });

  it("lets the file owner read derivative status", async () => {
    setSession("member-1", "member");
    setFile("member-1");
    mocks.findDerivative.mockResolvedValueOnce({
      status: "ready",
      generatedAt: new Date("2026-09-08T12:00:00.000Z"),
    });

    const response = await app.request(
      new Request("http://localhost:3000/api/files/files/file-1/derivative"),
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      status: "ready",
      generatedAt: "2026-09-08T12:00:00.000Z",
    });
  });

  it("denies owners access to member derivative status", async () => {
    setSession("owner-1", "owner");
    setFile("member-1");

    const response = await app.request(
      new Request("http://localhost:3000/api/files/files/file-1/derivative"),
    );

    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toMatchObject({
      code: "FILE_NOT_FOUND",
    });
    expect(mocks.findDerivative).not.toHaveBeenCalled();
  });

  it("lets the file owner queue video regeneration", async () => {
    setSession("member-1", "member");
    setFile("member-1");
    mocks.scheduleDerivativeGenerate.mockResolvedValueOnce({
      created: true,
      job: { id: "job-1", status: "queued" },
    });

    const response = await app.request(sameOriginPost());

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      status: "queued",
      generatedAt: null,
    });
    expect(mocks.scheduleDerivativeGenerate).toHaveBeenCalledWith({
      fileId: "file-1",
      reason: "manual-regenerate",
    });
  });

  it("reads the exact preview profile and matching job in a consistent snapshot", async () => {
    setSession("member-1", "member");
    setFile();
    const response = await app.request(sameOriginPost("GET"));
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      status: "none",
      generatedAt: null,
    });
    expect(mocks.findDerivative).toHaveBeenCalledWith({
      where: {
        fileId_kind_profile: {
          fileId: "file-1",
          kind: "preview",
          profile: "preview-1080p",
        },
      },
      select: { status: true, generatedAt: true, generationJobId: true },
    });
    expect(mocks.findJob).toHaveBeenCalledWith({
      where: {
        kind: "media.derivative.generate",
        dedupeKey: "media.derivative.generate:file-1:preview:preview-1080p",
      },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      select: { id: true, status: true },
    });
    expect(mocks.transaction).toHaveBeenCalledWith(expect.any(Array), {
      isolationLevel: "RepeatableRead",
    });
  });

  it("reads a RAW photo's JPEG status instead of a video copy's", async () => {
    setSession("member-1", "member");
    setFile("member-1", "application/octet-stream", "DSC_0001.NEF");
    const response = await app.request(sameOriginPost("GET"));
    expect(response.status).toBe(200);
    expect(mocks.findDerivative).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          fileId_kind_profile: {
            fileId: "file-1",
            kind: "photo",
            profile: "photo-jpeg",
          },
        },
      }),
    );
    expect(mocks.findJob).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          kind: "media.derivative.generate",
          dedupeKey: "media.derivative.generate:file-1:photo:photo-jpeg",
        },
      }),
    );
  });

  it.each([
    ["queued", null, null, "queued"],
    ["queued", "ready", "old-job", "queued"],
    ["queued", "failed", "job-1", "queued"],
    ["running", null, null, "processing"],
    ["running", "ready", "old-job", "processing"],
    ["running", "processing", "job-1", "processing"],
    ["running", "ready", "job-1", "ready"],
    ["failed", null, null, "failed"],
    ["dead", "failed", "job-1", "failed"],
    // A finished run can't outrank a preview that still works.
    ["dead", "ready", "old-job", "ready"],
    ["cancelled", null, null, "none"],
    ["cancelled", "ready", "old-job", "ready"],
    ["cancelled", "processing", "job-1", "stale"],
    ["cancelled", "stale", "job-1", "stale"],
    ["succeeded", null, null, "none"],
    ["succeeded", "ready", "job-1", "ready"],
  ])(
    "reports %s job with %s derivative owned by %s as %s",
    async (jobStatus, derivativeStatus, generationJobId, expectedStatus) => {
      setSession("member-1", "member");
      setFile();
      mocks.findJob.mockResolvedValueOnce({ id: "job-1", status: jobStatus });
      if (derivativeStatus)
        mocks.findDerivative.mockResolvedValueOnce({
          status: derivativeStatus,
          generationJobId,
          generatedAt: null,
        });
      const response = await app.request(sameOriginPost("GET"));
      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toEqual({
        status: expectedStatus,
        generatedAt: null,
      });
    },
  );

  it("reports a reused running job as processing", async () => {
    setSession("member-1", "member");
    setFile();
    mocks.scheduleDerivativeGenerate.mockResolvedValueOnce({
      created: false,
      job: { id: "job-1", status: "running" },
    });
    const response = await app.request(sameOriginPost());
    await expect(response.json()).resolves.toEqual({
      status: "processing",
      generatedAt: null,
    });
  });

  it("returns a safe unavailable response when status queries fail", async () => {
    setSession("member-1", "member");
    setFile();
    mocks.findDerivative.mockRejectedValueOnce(
      new Error("private database details"),
    );
    const response = await app.request(sameOriginPost("GET"));
    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toMatchObject({
      error: "Preview status unavailable.",
    });
  });

  it("returns a safe error when queueing fails", async () => {
    setSession("member-1", "member");
    setFile();
    mocks.scheduleDerivativeGenerate.mockRejectedValueOnce(
      new Error("private database details"),
    );
    const response = await app.request(sameOriginPost());
    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toMatchObject({
      error: "Failed to queue preview.",
    });
  });

  it.each(["GET", "POST"])(
    "rejects anonymous access before reading preview metadata",
    async (method) => {
      mocks.getRequestSession.mockResolvedValueOnce(null);
      const response = await app.request(sameOriginPost(method));
      expect(response.status).toBe(401);
      expect(mocks.findFile).not.toHaveBeenCalled();
      expect(mocks.findJob).not.toHaveBeenCalled();
      expect(mocks.scheduleDerivativeGenerate).not.toHaveBeenCalled();
    },
  );

  it.each(["GET", "POST"])(
    "returns 404 for a missing file without reading generation metadata",
    async (method) => {
      setSession("member-1", "member");
      mocks.findFile.mockResolvedValueOnce(null);
      const response = await app.request(sameOriginPost(method));
      expect(response.status).toBe(404);
      expect(mocks.findJob).not.toHaveBeenCalled();
      expect(mocks.scheduleDerivativeGenerate).not.toHaveBeenCalled();
    },
  );

  it.each(["GET", "POST"])(
    "returns a safe 503 when file authorization cannot query storage",
    async (method) => {
      setSession("member-1", "member");
      mocks.findFile.mockRejectedValueOnce(
        new Error("private connection details"),
      );
      const response = await app.request(sameOriginPost(method));
      expect(response.status).toBe(503);
      expect(await response.text()).not.toContain("private");
    },
  );

  it("rejects cross-origin generation before authentication", async () => {
    const response = await app.request(
      new Request("http://localhost:3000/api/files/files/file-1/derivative", {
        method: "POST",
        headers: { host: "localhost:3000", origin: "https://other.example" },
      }),
    );
    expect(response.status).toBe(403);
    expect(mocks.getRequestSession).not.toHaveBeenCalled();
    expect(mocks.scheduleDerivativeGenerate).not.toHaveBeenCalled();
  });

  it("rejects generation for non-video files", async () => {
    setSession("member-1", "member");
    setFile("member-1", "image/png");
    const response = await app.request(sameOriginPost());
    expect(response.status).toBe(400);
    expect(mocks.scheduleDerivativeGenerate).not.toHaveBeenCalled();
  });

  it("denies owners from queueing regeneration for member videos", async () => {
    setSession("owner-1", "owner");
    setFile("member-1");

    const response = await app.request(sameOriginPost());

    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toMatchObject({
      code: "FILE_NOT_FOUND",
    });
    expect(mocks.scheduleDerivativeGenerate).not.toHaveBeenCalled();
  });

  it("does not queue manual regeneration when previews are disabled", async () => {
    setSession("member-1", "member");
    setFile("member-1");
    mocks.getSystemSettings.mockResolvedValueOnce({
      mediaPreviewEnabled: false,
    });

    const response = await app.request(sameOriginPost());

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({
      error: "Smaller video copies are off.",
    });
    expect(mocks.scheduleDerivativeGenerate).not.toHaveBeenCalled();
  });

  describe("playable copy", () => {
    const videoCopy = (method = "POST") =>
      app.request(
        new Request("http://localhost:3000/api/files/files/file-1/video-copy", {
          method,
          headers: { host: "localhost:3000", origin: "http://localhost:3000" },
        }),
      );

    beforeEach(() => {
      mocks.getSystemSettings.mockResolvedValue({
        mediaPreviewEnabled: true,
        mediaPreviewGenerateOnFirstView: true,
      });
      mocks.scheduleDerivativeGenerate.mockResolvedValue({
        created: true,
        job: { id: "job-1", status: "queued" },
      });
    });

    it("asks for a copy when the owner's browser can't play the video", async () => {
      setSession("member-1", "member");
      setFile("member-1", "video/quicktime", "clip.mov");

      const response = await videoCopy();

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toEqual({
        status: "queued",
        generatedAt: null,
      });
      expect(mocks.scheduleDerivativeGenerate).toHaveBeenCalledWith({
        fileId: "file-1",
        reason: "unplayable",
      });
    });

    it("leaves it to Generate when copies on first play are off", async () => {
      setSession("member-1", "member");
      setFile("member-1");
      mocks.getSystemSettings.mockResolvedValue({
        mediaPreviewEnabled: true,
        mediaPreviewGenerateOnFirstView: false,
      });

      const response = await videoCopy();

      await expect(response.json()).resolves.toMatchObject({ status: "none" });
      expect(mocks.scheduleDerivativeGenerate).not.toHaveBeenCalled();
    });

    it("only reads the status on GET", async () => {
      setSession("member-1", "member");
      setFile("member-1");

      const response = await videoCopy("GET");

      await expect(response.json()).resolves.toMatchObject({ status: "none" });
      expect(mocks.scheduleDerivativeGenerate).not.toHaveBeenCalled();
    });

    it.each([
      ["another member's video", "owner-1", "member-1", "video/mp4"],
      ["a file that is not a video", "member-1", "member-1", "image/png"],
    ])("refuses %s", async (_case, actor, fileOwner, mimeType) => {
      setSession(actor, actor === "owner-1" ? "owner" : "member");
      setFile(fileOwner, mimeType);

      const response = await videoCopy();

      expect(response.status).toBe(404);
      expect(mocks.scheduleDerivativeGenerate).not.toHaveBeenCalled();
    });
  });
});
