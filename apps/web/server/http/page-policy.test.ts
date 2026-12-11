import { describe, expect, it } from "vite-plus/test";

import { pageContentSecurityPolicy } from "./page-policy";

describe("pageContentSecurityPolicy", () => {
  it("allows each inline script by hash and leaves script files to 'self'", () => {
    const policy = pageContentSecurityPolicy(
      '<head><script>\n</script></head><script type="module" src="/assets/app.js"></script>',
    );
    expect(policy).toBe(
      "script-src 'self' 'wasm-unsafe-eval' 'sha256-AbpHGcgLb+kRsJGnwFEktk7uzpZOCcBY74+YBdrKVGs='; object-src 'self'; base-uri 'self'",
    );
  });
});
