import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vite-plus/test";

const mocks = vi.hoisted(() => ({
  getSharedFileContent: vi.fn(),
  getSharedNestedFileContent: vi.fn(),
  getPrivatePreviewStatus: vi.fn(),
  getSystemSettings: vi.fn(),
  scheduleDerivativeGenerate: vi.fn(),
}));

vi.mock("@/server/sharing/service", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/sharing/service")>()),
  sharingService: {
    getSharedFileContent: mocks.getSharedFileContent,
    getSharedNestedFileContent: mocks.getSharedNestedFileContent,
  },
}));
vi.mock("@/server/files/derivative-status", () => ({
  getPrivatePreviewStatus: mocks.getPrivatePreviewStatus,
}));
vi.mock("@/server/settings", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/settings")>()),
  getSystemSettings: mocks.getSystemSettings,
}));
vi.mock("@staaash/db/media-derivatives", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@staaash/db/media-derivatives")>()),
  scheduleDerivativeGenerate: mocks.scheduleDerivativeGenerate,
}));

const { app } = await import("@/server/http/app");

const ask = (path: string, method = "POST") =>
  app.request(
    new Request(`http://drive.test${path}`, {
      method,
      headers: { origin: "http://drive.test", host: "drive.test" },
    }),
  );

const shared = (viewerKind: string) => ({
  file: { id: "file-1", viewerKind },
  downloadDisabled: false,
});

describe("shared video copy route", () => {
  beforeEach(() => {
    mocks.getSharedFileContent.mockResolvedValue(shared("video"));
    mocks.getSharedNestedFileContent.mockResolvedValue(shared("video"));
    mocks.getSystemSettings.mockResolvedValue({
      mediaPreviewEnabled: true,
      mediaPreviewGenerateOnFirstView: true,
    });
    mocks.scheduleDerivativeGenerate.mockResolvedValue({
      job: { status: "queued" },
    });
  });
  afterEach(() => vi.clearAllMocks());

  it("asks for a copy of any size when there is none", async () => {
    mocks.getPrivatePreviewStatus.mockResolvedValue({
      status: "none",
      generatedAt: null,
    });

    const response = await ask("/s/tok/files/file-1/video-copy");

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      status: "queued",
      generatedAt: null,
    });
    expect(mocks.getSharedNestedFileContent).toHaveBeenCalledWith({
      token: "tok",
      fileId: "file-1",
      shareAccessCookieValue: null,
    });
    expect(mocks.scheduleDerivativeGenerate).toHaveBeenCalledWith({
      fileId: "file-1",
      reason: "unplayable",
    });
  });

  it.each(["ready", "queued", "processing", "failed"])(
    "leaves a %s copy alone",
    async (status) => {
      mocks.getPrivatePreviewStatus.mockResolvedValue({
        status,
        generatedAt: null,
      });

      const response = await ask("/s/tok/video-copy");

      expect(response.status).toBe(200);
      expect((await response.json()).status).toBe(status);
      expect(mocks.scheduleDerivativeGenerate).not.toHaveBeenCalled();
    },
  );

  it("only reads the status on GET", async () => {
    mocks.getPrivatePreviewStatus.mockResolvedValue({
      status: "none",
      generatedAt: null,
    });

    const response = await ask("/s/tok/video-copy", "GET");

    expect((await response.json()).status).toBe("none");
    expect(mocks.scheduleDerivativeGenerate).not.toHaveBeenCalled();
  });

  it.each([
    ["copies are off", { mediaPreviewEnabled: false }],
    [
      "copies on first play are off",
      { mediaPreviewEnabled: true, mediaPreviewGenerateOnFirstView: false },
    ],
  ])("makes no copy when %s", async (_case, settings) => {
    mocks.getPrivatePreviewStatus.mockResolvedValue({
      status: "none",
      generatedAt: null,
    });
    mocks.getSystemSettings.mockResolvedValue(settings);

    const response = await ask("/s/tok/video-copy");

    expect(response.status).toBe(200);
    expect((await response.json()).status).toBe("none");
    expect(mocks.scheduleDerivativeGenerate).not.toHaveBeenCalled();
  });

  it("refuses a file that is not a video", async () => {
    mocks.getSharedFileContent.mockResolvedValue(shared("image"));

    const response = await ask("/s/tok/video-copy");

    expect(response.status).toBe(404);
    expect(mocks.getPrivatePreviewStatus).not.toHaveBeenCalled();
    expect(mocks.scheduleDerivativeGenerate).not.toHaveBeenCalled();
  });
});
