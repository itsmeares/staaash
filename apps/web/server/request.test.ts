import { afterEach, describe, expect, it, vi } from "vite-plus/test";

const makeHeaders = (values: Record<string, string> = {}) => ({
  get(name: string) {
    return values[name] ?? null;
  },
});

const directIpHeaders = makeHeaders({
  "x-forwarded-proto": "http",
  host: "46.1.113.7:2113",
});

// The address is read once, when the module loads.
const load = (publicUrl?: string) => {
  vi.stubEnv("STAAASH_PUBLIC_URL", publicUrl);
  vi.resetModules();
  return import("./request");
};

describe("request base URLs", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("falls back to request headers for share URLs", async () => {
    const { getShareBaseUrl } = await load();

    expect(getShareBaseUrl(directIpHeaders)).toBe("http://46.1.113.7:2113");
  });

  it("uses the canonical public URL for share URLs when configured", async () => {
    const { getShareBaseUrl } = await load("https://drive.example.com/");

    expect(getShareBaseUrl(directIpHeaders)).toBe("https://drive.example.com");
  });

  it("accepts a canonical HTTP URL for IP-only installs", async () => {
    const { getShareBaseUrl } = await load("http://46.1.113.7:2113/");

    expect(getShareBaseUrl(directIpHeaders)).toBe("http://46.1.113.7:2113");
  });

  it("uses the preserved host and forwarded HTTPS protocol for Caddy", async () => {
    const { getBaseUrl } = await load();

    expect(
      getBaseUrl(
        makeHeaders({
          host: "drive.example.com",
          "x-forwarded-proto": "https",
        }),
      ),
    ).toBe("https://drive.example.com");
  });

  it("ignores forwarded hosts and reads the first of several proxies", async () => {
    const { getBaseUrl } = await load();

    expect(
      getBaseUrl(
        makeHeaders({
          host: "drive.example.com",
          "x-forwarded-host": "attacker.example",
          "x-forwarded-proto": "https, http",
        }),
      ),
    ).toBe("https://drive.example.com");
  });

  it("falls back to localhost for malformed host headers", async () => {
    const { getBaseUrl } = await load();

    expect(getBaseUrl(makeHeaders({ host: "drive.example.com/path" }))).toBe(
      "http://localhost",
    );
  });
});
