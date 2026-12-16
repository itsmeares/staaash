import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vite-plus/test";

const writeInstanceUpdateCheck = vi.fn();
const mockFindUnique = vi.fn();

vi.mock("@staaash/db/instance", () => ({
  writeInstanceUpdateCheck,
}));

vi.mock("@staaash/db/client", () => ({
  getPrisma: () => ({
    systemSettings: { findUnique: mockFindUnique },
  }),
}));

const job = {
  id: "job-1",
  kind: "update.check",
  status: "queued",
  payloadJson: {},
  dedupeKey: null,
  runAt: new Date("2026-04-06T12:00:00.000Z"),
  lockedAt: null,
  lockedBy: null,
  attemptCount: 0,
  maxAttempts: 5,
  lastError: null,
  createdAt: new Date("2026-04-06T12:00:00.000Z"),
  updatedAt: new Date("2026-04-06T12:00:00.000Z"),
} as const;

const githubReleases = [
  { tag_name: "v1.3.0-rc.1", prerelease: true, body: "Try the next one." },
  {
    tag_name: "v1.2.1",
    name: "Staaash 1.2.1",
    body: "A small fix release.",
    published_at: "2026-10-01T10:00:00Z",
    html_url: "https://github.com/itsmeares/staaash/releases/tag/v1.2.1",
  },
  { tag_name: "v1.4.0", draft: true, body: "Not published." },
  { tag_name: "v1.2.0", body: "The redesign." },
  { tag_name: "nightly", body: "Not a version." },
];

const stubGitHub = (response: Partial<Response> & { json?: () => unknown }) => {
  const fetchMock = vi.fn().mockResolvedValue({
    ok: true,
    status: 200,
    json: async () => githubReleases,
    ...response,
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
};

const savedReleases = () =>
  (
    writeInstanceUpdateCheck.mock.calls[0]![0] as {
      releases: Array<{ version: string }>;
    }
  ).releases.map((release) => release.version);

describe("update check handler", () => {
  const env = { ...process.env };

  beforeEach(() => {
    process.env.NODE_ENV = "production";
    process.env.APP_VERSION = "1.2.0";
    delete process.env.STAAASH_VERSION;
    delete process.env.UPDATE_CHECK_TOKEN;
    mockFindUnique.mockResolvedValue({
      updateCheckEnabled: true,
      updateCheckRepository: "itsmeares/staaash",
      updateChannel: null,
    });
  });

  afterEach(() => {
    process.env = { ...env };
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  it("stores published stable releases, newest first, with their notes", async () => {
    stubGitHub({});
    const { handleUpdateCheck } = await import("./update-check.js");

    await handleUpdateCheck(job);

    expect(savedReleases()).toEqual(["1.2.1", "1.2.0"]);
    expect(writeInstanceUpdateCheck).toHaveBeenCalledWith(
      expect.objectContaining({
        releases: expect.arrayContaining([
          {
            version: "1.2.1",
            name: "Staaash 1.2.1",
            notes: "A small fix release.",
            publishedAt: "2026-10-01T10:00:00Z",
            url: "https://github.com/itsmeares/staaash/releases/tag/v1.2.1",
          },
        ]),
      }),
    );
  });

  it("follows release candidates when a pre-release is running", async () => {
    process.env.APP_VERSION = "1.2.0-rc.3";
    stubGitHub({});
    const { handleUpdateCheck } = await import("./update-check.js");

    await handleUpdateCheck(job);

    expect(savedReleases()).toEqual(["1.3.0-rc.1", "1.2.1", "1.2.0"]);
  });

  it.each([
    {
      label: "details and summary wrappers",
      body: "<details open>\n<summary>Full changelog</summary>\n\n- Fixed uploads\n\n</details>",
      notes: "## Full changelog\n\n- Fixed uploads",
    },
    {
      label: "GitHub-only markup",
      body: [
        "# 🚀 Staaash 2.0.0",
        "",
        "<!-- Write one or two sentences for people updating. -->",
        "Your drive, faster.<!--",
        "  Draft left in by hand.",
        "-->",
        "",
        '<img src="https://example.com/a.png" alt="Drive"> See <https://example.com>.',
        "",
        "> [!WARNING]",
        "> Back up first.",
        "",
        "<details><summary><b>🐛 Bug fixes (16)</b></summary>",
        "",
        "- *(files)* Keep names (#1)",
        "",
        "</details>",
        "",
        "<details><summary><b>📦 Dependencies (2)</b></summary>",
        "",
        "- Update node (#2)",
        "",
        "</details>",
        "",
        "Thanks.",
      ].join("\r\n"),
      notes: [
        "Your drive, faster.",
        "",
        " See <https://example.com>.",
        "",
        "> Back up first.",
        "",
        "## 🐛 Bug fixes (16)",
        "",
        "- *(files)* Keep names (#1)",
        "",
        "",
        "",
        "",
        "Thanks.",
      ].join("\n"),
    },
    {
      label: "download tables",
      body: [
        "## 🌟 Highlights",
        "",
        "- **Faster.** Opens faster.",
        "",
        "## 📥 Downloads",
        "",
        "| Server | |",
        "| --- | --- |",
        "| 🐳 Docker | [docker-compose.yml](https://example.com/c.yml) |",
        "",
        "  | Desktop app | x64 | ARM64 |",
        "  | --- | --- | --- |",
        "  | Linux | [AppImage](https://example.com/a) | [AppImage](https://example.com/b) |",
        "",
        "## ✨ New features",
        "",
        "- Add a thing (#1)",
        "",
        "## Faster Downloads",
        "",
        "| Before | After |",
        "",
        "## 📥 Downloads",
        "",
        "| Server | |",
        "",
        "If Staaash is useful to you, star it.",
      ].join("\n"),
      notes: [
        "## 🌟 Highlights",
        "",
        "- **Faster.** Opens faster.",
        "",
        "## ✨ New features",
        "",
        "- Add a thing (#1)",
        "",
        "## Faster Downloads",
        "",
        "| Before | After |",
        "",
        "If Staaash is useful to you, star it.",
      ].join("\n"),
    },
    {
      label: "managed metadata",
      body: 'Notes.\n\n<!-- staaash:release-provenance:start -->\n<!-- {"schemaVersion":1} -->\n<!-- staaash:release-provenance:end -->',
      notes: "Notes.",
    },
    {
      label: "metadata without notes",
      body: "<!-- staaash:release-provenance:start -->\n<!-- {} -->\n<!-- staaash:release-provenance:end -->",
      notes: "",
    },
    {
      label: "metadata crossing the length limit",
      body:
        "Notes.\n\n<!-- staaash:release-provenance:start -->\n" +
        "x".repeat(20_000) +
        "\n<!-- staaash:release-provenance:end -->",
      notes: "Notes.",
    },
    {
      label: "long notes",
      body: "x".repeat(20_001),
      notes: "x".repeat(20_000),
    },
    ...["```", "~~~"].map((fence) => ({
      label: `${fence} code examples`,
      body: `${fence}html\n<details>\n<summary>Example</summary>\n<!-- staaash:release-provenance:start -->\n<!-- example -->\n<!-- staaash:release-provenance:end -->\n</details>\n${fence}`,
      notes: `${fence}html\n<details>\n<summary>Example</summary>\n<!-- staaash:release-provenance:start -->\n<!-- example -->\n<!-- staaash:release-provenance:end -->\n</details>\n${fence}`,
    })),
    {
      label: "tags hidden inside tags",
      body: "Safe <<b>!-- x --!>text<scr<b>ipt>.",
      notes: "Safe text.",
    },
    {
      label: "inline code examples",
      body: "Use `<details>` or ``<summary>``.\nStart a comment with `<!--`.\nMore.",
      notes:
        "Use `<details>` or ``<summary>``.\nStart a comment with `<!--`.\nMore.",
    },
  ])("cleans $label before storing notes", async ({ body, notes }) => {
    stubGitHub({ json: async () => [{ tag_name: "v1.2.1", body }] });
    const { handleUpdateCheck } = await import("./update-check.js");

    await handleUpdateCheck(job);

    expect(writeInstanceUpdateCheck).toHaveBeenCalledWith(
      expect.objectContaining({
        releases: [expect.objectContaining({ notes })],
      }),
    );
  });

  it("keeps to stable when the owner picked it, even on a pre-release", async () => {
    process.env.APP_VERSION = "1.2.0-rc.3";
    mockFindUnique.mockResolvedValue({
      updateCheckEnabled: true,
      updateCheckRepository: "itsmeares/staaash",
      updateChannel: "stable",
    });
    stubGitHub({});
    const { handleUpdateCheck } = await import("./update-check.js");

    await handleUpdateCheck(job);

    expect(savedReleases()).toEqual(["1.2.1", "1.2.0"]);
  });

  it("does nothing when checks are switched off", async () => {
    mockFindUnique.mockResolvedValue({
      updateCheckEnabled: false,
      updateCheckRepository: "itsmeares/staaash",
    });
    const fetchMock = stubGitHub({});
    const { handleUpdateCheck } = await import("./update-check.js");

    await handleUpdateCheck(job);

    expect(fetchMock).not.toHaveBeenCalled();
    expect(writeInstanceUpdateCheck).not.toHaveBeenCalled();
  });

  it("records an error without releases when GitHub fails", async () => {
    stubGitHub({ ok: false, status: 503 });
    const { handleUpdateCheck } = await import("./update-check.js");

    await handleUpdateCheck(job);

    expect(writeInstanceUpdateCheck).toHaveBeenCalledWith({
      checkedAt: expect.any(Date),
      error: "GitHub answered 503.",
    });
  });

  it("records an error when no repository is set", async () => {
    mockFindUnique.mockResolvedValue({
      updateCheckEnabled: true,
      updateCheckRepository: " ",
    });
    const { handleUpdateCheck } = await import("./update-check.js");

    await handleUpdateCheck(job);

    expect(writeInstanceUpdateCheck).toHaveBeenCalledWith({
      checkedAt: expect.any(Date),
      error: "No release repository is set.",
    });
  });

  it("sends the optional token to GitHub", async () => {
    process.env.UPDATE_CHECK_TOKEN = "secret-token";
    const fetchMock = stubGitHub({});
    const { handleUpdateCheck } = await import("./update-check.js");

    await handleUpdateCheck(job);

    const headers = fetchMock.mock.calls[0]![1].headers as Headers;
    expect(headers.get("Authorization")).toBe("Bearer secret-token");
  });

  it("skips outside production", async () => {
    process.env.NODE_ENV = "development";
    const fetchMock = stubGitHub({});
    const { handleUpdateCheck } = await import("./update-check.js");

    await handleUpdateCheck(job);

    expect(fetchMock).not.toHaveBeenCalled();
  });
});
